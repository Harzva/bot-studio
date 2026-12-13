'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { isDeepStrictEqual } = require('node:util');
const { Store } = require('../src/store');
const { mergeTaskResults } = require('../src/state');
const { validBotId } = require('../src/persistence');
const { protectWorkspaceBindings } = require('../src/agent-workspace-binding');
const { normalizeHiddenBotIds } = require('../src/bot-scope');
const { normalizePrimary } = require('../src/desktop-tools');
const { protectRendererBotSettings, protectRendererPreferences } = require('../src/bot-settings-state');
const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');
const { createOwnerSettingsActions } = require('../src/agent-settings-owner-actions');
const { createAgentSettingsService } = require('../src/agent-settings-service');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { MemorySummaryReceipts } = require('../src/memory-summary');

const copy = value => JSON.parse(JSON.stringify(value));
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const lifecycle = fs.readFileSync(path.join(__dirname, '../src/main-domains/window-lifecycle.js'), 'utf8');
const { registerSettingsModelsIpc } = require('../src/main-domains/ipc-settings-models');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
function segment(source, from, until) {
  const start = source.indexOf(from), end = source.indexOf(until, start);
  assert(start >= 0 && end > start, 'production source boundaries must exist: ' + from);
  return source.slice(start, end);
}
function initialState() {
  return { ownerSettingsRevision: 7, settingsPreferencesRevision: 3, agentWorkspaceRevision: 0,
    primaryBotId: 'brain', activeId: 'worker', hiddenBotIds: [], showProgress: false, showToolDetails: false,
    bots: ['brain', 'worker'].map(id => ({ id, name: id, persona: 'CURRENT_' + id, settingsRevision: 5,
      supervisionEnabled: false, permissionRevision: 0, toolsEnabled: false, containerEnabled: false, messages: [],
      files: [{ id: 'file_' + id, name: 'kept.csv', content: 'CURRENT_FILE' }],
      memory: { profile: 'CURRENT_MEMORY', journal: [] }, skills: [] })) };
}
function mainFixture(t, startingState = initialState()) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-settings-state-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const rawStore = new Store(home);
  assert.equal(rawStore.save(startingState).ok, true);
  const saves = [], pushed = [], ensured = [], order = [], audits = [];
  let writable = true, handler, humanPrimaryCalls = 0;
  const settingsCommitContext = createSettingsCommitContext();
  const context = vm.createContext({ currentState: copy(startingState), settingsCommitContext, profileWriteBlocked:false,
    JSON, require: require('node:module').createRequire(path.join(__dirname, '../main.js')), memorySummaryReceipts: new MemorySummaryReceipts(),
    protectExecutorState: require('../src/executor-state').protectExecutorState,
    pruneMarketInstalled: require('../src/market-installed').pruneMarketInstalled,
    app: { getPath: () => home }, assertExecutionOpen() {}, assertOrgWorkspaceCompatibility() {},
    mergeTaskResults, validBotId, protectWorkspaceBindings, normalizeHiddenBotIds, normalizePrimary, isDeepStrictEqual,
    protectRendererBotSettings, protectRendererPreferences, streams: new Map(),
    screenManager: { sessions: new Map() }, screens: { close() { throw Error('no screen should close'); } },
    remoteTaskProjection: { clear() {} }, remoteExecution: { status: () => ({ epoch: 1 }) },
    syncChannels() {},
    sendWorkbench(channel, state) { pushed.push({ channel, state: copy(state) }); },
    toolHistory: { record(event) { audits.push(copy(event)); } },
    desktopTools: { setPrimary(id) { humanPrimaryCalls++; return { ok: true, primaryBotId: id, human: true }; } },
    handle(channel, fn) { if (channel === 'primary:set') { assert(!handler); handler = fn; } }
  });
  context.botById = id => context.currentState.bots.find(bot => bot.id === id);
  context.replaceCurrentState = next => {
    order.push({ type: 'replace', previousPrimary: context.currentState.primaryBotId, nextPrimary: next.primaryBotId });
    context.currentState = next;
  };
  context.store = {
    save(next) {
      order.push({ type: 'save', currentPrimary: context.currentState.primaryBotId, nextPrimary: next.primaryBotId });
      if (!writable) return { ok: false, code: 'TEST_WRITE_FAILED', message: 'owned fixture cannot save' };
      const result = rawStore.save(next);
      if (result.ok) saves.push(copy(next));
      return result;
    },
    ensureSpace(id) { ensured.push(id); },
    load: () => rawStore.load()
  };
  // Run the actual app's store gate, commit adapter and renderer-save path.
  context.mainCtx = context;
  vm.runInContext(segment(lifecycle, 'const saveBotState = mainCtx.store.save.bind(mainCtx.store);', 'mainCtx.agentPluginManager = await'), context);
  vm.runInContext(segment(main, 'function commitAgentSettingsState(', '\nfunction isEmptyStudioVault('), context);
  vm.runInContext(segment(main, 'function saveRendererState(', '\nfunction changeScreenControl('), context);
  Object.assign(context, require('../src/optional-market-desktop'));
  registerSettingsModelsIpc({ ctx: context, handle: context.handle, ipcMain: { handle: context.handle } });
  assert.equal(typeof handler, 'function');
  Object.assign(context, { ownerSettingHandlers: new Map([['primary:set', handler]]), createOwnerSettingsActions, createAgentSettingsHost,
    readExistingDashboardOrganization: require('../src/bot-dashboard-host').readExistingDashboardOrganization,
    config: null, agentWorkspace: null, desktopCompanion: null, getVault: () => null });
  // Execute the production adapter with the same commit context and store
  // revision guard that a running desktop uses.
  const ownerAction = vm.runInContext(segment(lifecycle, 'const invokeOwnerSetting = (channel, ...args) => {',
    "const { createCliBridgeSettings } = require('../cli-bridge-settings');") + '\nownerAction', context);
  const settingsHost = context.agentSettings;
  const approvals = [];
  const service = createAgentSettingsService({ getState: () => context.currentState, ownerAction,
    approve: async detail => { approvals.push(copy(detail)); return true; } });
  return { home, context, rawStore, saves, pushed, ensured, order, audits, approvals, settingsCommitContext,
    save: next => context.saveRendererState(next),
    deps: () => service.depsFor({ botId: 'brain', spaceId: null }),
    classDeps: () => settingsHost.depsFor({ botId: 'brain', spaceId: null }),
    primary: id => handler({}, id),
    humanPrimaryCalls: () => humanPrimaryCalls,
    failWrites() { writable = false; } };
}

test('actual main rejects an old owner revision before any save and publishes the authoritative state', t => {
  const f = mainFixture(t), before = copy(f.context.currentState), stale = copy(before);
  stale.ownerSettingsRevision = 6;
  stale.bots[1].name = 'OLD_NAME'; stale.bots[1].files = [];
  stale.bots[1].memory.profile = 'OLD_MEMORY'; stale.hiddenBotIds = ['worker'];
  stale.bots.push({ id: 'removed_by_agent', name: 'must not resurrect' });
  const result = f.save(stale);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STALE_SETTINGS_STATE');
  assert.deepEqual(f.saves, []);
  assert.deepEqual(f.order, []);
  assert.deepEqual(f.ensured, []);
  assert.deepEqual(copy(f.context.currentState), before);
  assert.deepEqual(f.pushed, [{ channel: 'state:changed', state: before }]);
  assert.deepEqual(f.rawStore.load().bots, before.bots);
});

test('a renderer without an owner revision cannot overwrite a newer owner operation', t => {
  const f = mainFixture(t), stale = copy(f.context.currentState);
  delete stale.ownerSettingsRevision;
  stale.bots = stale.bots.filter(bot => bot.id !== 'worker');
  assert.equal(f.save(stale).code, 'STALE_SETTINGS_STATE');
  assert.equal(f.context.currentState.bots.length, 2);
  assert.equal(f.saves.length, 0);
  assert.equal(f.pushed[0].state.ownerSettingsRevision, 7);
});

test('a fresh owner revision still lets human renderer edits save and advances only changed profile/preferences versions', t => {
  const f = mainFixture(t), incoming = copy(f.context.currentState);
  incoming.bots[1].name = 'Human reviewed name';
  incoming.bots[1].messages.push({ id: 'fresh', role: 'user', text: 'Keep human chat' });
  incoming.showProgress = true;
  assert.equal(f.save(incoming).ok, true);
  assert.equal(f.saves.length, 1);
  assert.equal(f.saves[0].ownerSettingsRevision, 7, 'ordinary UI does not enter an Agent owner context');
  assert.equal(f.saves[0].bots[1].settingsRevision, 6);
  assert.equal(f.saves[0].settingsPreferencesRevision, 4);
  assert.equal(f.saves[0].bots[1].messages[0].id, 'fresh');
  assert.equal(f.pushed.at(-1).state.bots[1].name, 'Human reviewed name');
  assert.deepEqual(f.ensured, ['brain', 'worker']);
});

test('matching owner revision with old profile and preferences versions retains new settings while saving fresh chat', t => {
  const f = mainFixture(t), incoming = copy(f.context.currentState);
  incoming.bots[1].settingsRevision = 4;
  incoming.bots[1].name = 'STALE_NAME'; incoming.bots[1].persona = 'STALE_PERSONA';
  incoming.settingsPreferencesRevision = 2; incoming.showProgress = true;
  incoming.bots[1].messages.push({ id: 'new-chat', role: 'user', text: 'Preserve this chat result' });
  assert.equal(f.save(incoming).ok, true);
  const state = f.context.currentState;
  assert.equal(state.ownerSettingsRevision, 7);
  assert.equal(state.bots[1].name, 'worker'); assert.equal(state.bots[1].persona, 'CURRENT_worker');
  assert.equal(state.bots[1].settingsRevision, 5);
  assert.equal(state.showProgress, false); assert.equal(state.settingsPreferencesRevision, 3);
  assert.equal(state.bots[1].messages.at(-1).id, 'new-chat');
  assert.equal(f.pushed.at(-1).channel, 'state:changed');
  assert.equal(incoming.bots[1].name, 'STALE_NAME', 'caller snapshot stays untouched');
});

test('actual main class/preferences binding preserves queued chat through field versions without advancing the owner collection revision', async t => {
  const f = mainFixture(t), queued = copy(f.context.currentState), deps = f.classDeps();
  await deps.settingsUpdate({ target: 'class', botId: 'worker', expectedRevision: 5, patch: { name: 'Agent reviewed class' } });
  await deps.settingsUpdate({ target: 'preferences', expectedRevision: 3, patch: { showProgress: true } });
  assert.equal(f.context.currentState.ownerSettingsRevision, 7);
  queued.bots[1].messages.push({ id: 'queued-chat', role: 'user', text: 'Keep the chat queued before the Agent edits' });
  assert.equal(f.save(queued).ok, true);
  assert.equal(f.context.currentState.ownerSettingsRevision, 7);
  assert.equal(f.context.currentState.bots[1].name, 'Agent reviewed class');
  assert.equal(f.context.currentState.bots[1].settingsRevision, 6);
  assert.equal(f.context.currentState.showProgress, true);
  assert.equal(f.context.currentState.settingsPreferencesRevision, 4);
  assert.equal(f.context.currentState.bots[1].messages.at(-1).id, 'queued-chat');
});

test('Store restart preserves both owner and preference revisions, including legitimate zero values', t => {
  const f = mainFixture(t);
  const first = new Store(f.home).load();
  assert.equal(first.ownerSettingsRevision, 7);
  assert.equal(first.settingsPreferencesRevision, 3);
  assert.equal(f.rawStore.save({ ...first, ownerSettingsRevision: 0, settingsPreferencesRevision: 0 }).ok, true);
  const restarted = new Store(f.home).load();
  assert.equal(restarted.ownerSettingsRevision, 0);
  assert.equal(restarted.settingsPreferencesRevision, 0);
});

test('real renderer applySnapshot and snapshot round-trip both revision fields without dropping new chat', () => {
  const context = vm.createContext({ state: {}, jarvisReturnBotId: null, pendingSpaceBotId: null,
    normalizeBot: value => copy(value), normalizeHiddenBotIds: ids => Array.isArray(ids) ? ids.slice() : [],
    normalizeBoardDrafts: value => value || {}, syncModeFields() {}, normalizeJarvisView() {},
    window: { OpenBotCompanion: { normalizeMode: value => value || 'natural' }, OpenBotCanvasLayout: { normalize: value => value || {} } }
  });
  context.botById = id => context.state.bots.find(bot => bot.id === id);
  vm.runInContext(segment(renderer, 'var SIDEBAR_VIEW_ORDER =', '\nvar state ='), context);
  vm.runInContext(segment(renderer, 'function applySnapshot(d){', '\nfunction ensureData(){'), context);
  vm.runInContext(segment(renderer, 'function snapshot(){', '\nfunction save(){'), context);
  const state = { ...initialState(), ownerSettingsRevision: 23, settingsPreferencesRevision: 17, botMode: 'all',
    sidebarViews: ['projects', 'files', 'bots'], sidebarSwitchStyle: 'dropdown' };
  assert.equal(context.applySnapshot(state), true);
  context.state.bots[1].messages.push({ id: 'renderer-chat', text: 'New input after load' });
  const next = context.snapshot();
  assert.equal(next.ownerSettingsRevision, 23);
  assert.equal(next.settingsPreferencesRevision, 17);
  assert.deepEqual(copy(next.sidebarViews), ['bots', 'projects'], 'canonical order retains current views and drops the retired files view');
  assert.equal(next.sidebarSwitchStyle, 'dropdown');
  assert.equal(next.bots[1].messages.at(-1).id, 'renderer-chat');
  for (const invalid of [undefined, -1, 1.5, '23', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(context.applySnapshot({ ...state, ownerSettingsRevision: invalid, settingsPreferencesRevision: invalid }), true);
    assert.equal(context.snapshot().ownerSettingsRevision, 0);
    assert.equal(context.snapshot().settingsPreferencesRevision, 0);
  }
});

for (const [actionId, args] of [['bot.hide', { botId: 'worker' }], ['memory.clear', { botId: 'worker', kind: 'profile' }]]) {
  test('real service/owner/main ' + actionId + ' advances owner revision so an old renderer snapshot cannot reverse its commit', async t => {
    const f = mainFixture(t), stale = copy(f.context.currentState);
    const result = await f.deps().settingsAction({ actionId, args });
    assert.equal(result.ok, true);
    assert.equal(f.context.currentState.ownerSettingsRevision, 8);
    assert.equal(new Store(f.home).load().ownerSettingsRevision, 8);
    const savesAfterOwnerCommit = f.saves.length;
    assert.equal(f.save(stale).code, 'STALE_SETTINGS_STATE');
    assert.equal(f.saves.length, savesAfterOwnerCommit);
    if (actionId === 'bot.hide') assert.deepEqual(Array.from(f.context.currentState.hiddenBotIds), ['worker']);
    else assert.equal(f.context.currentState.bots[1].memory.profile, '');
  });
}

test('actual primary:set commits the next state under the old primary actor before replacing currentState', async t => {
  const f = mainFixture(t);
  const result = await f.deps().settingsAction({ actionId: 'primary.change', args: { botId: 'worker' } });
  assert.equal(result.ok, true);
  assert.equal(result.committed, true);
  assert.equal(result.accessRevoked, true);
  assert.equal(result.readbackRequired, true);
  assert.equal(f.humanPrimaryCalls(), 0, 'Agent branch must not mutate through the human DesktopTools.setPrimary path');
  assert.deepEqual(f.order, [
    { type: 'save', currentPrimary: 'brain', nextPrimary: 'worker' },
    { type: 'replace', previousPrimary: 'brain', nextPrimary: 'worker' }
  ]);
  assert.equal(f.context.currentState.primaryBotId, 'worker');
  assert.equal(f.context.currentState.ownerSettingsRevision, 8);
  assert.equal(new Store(f.home).load().primaryBotId, 'worker');
  assert.equal(f.approvals[0].action, 'primary.change');
  assert.equal(f.audits[0].decision, 'agent-authorized');
});

test('failed primary:set persistence leaves the old primary and owner revision unchanged', async t => {
  const f = mainFixture(t), before = copy(f.context.currentState);
  f.failWrites();
  const result = await f.deps().settingsAction({ actionId: 'primary.change', args: { botId: 'worker' } });
  assert.equal(result.ok, false);
  assert.deepEqual(copy(f.context.currentState), before);
  assert.equal(new Store(f.home).load().primaryBotId, 'brain');
  assert.equal(new Store(f.home).load().ownerSettingsRevision, 7);
  assert.equal(f.order.some(event => event.type === 'replace'), false);
  assert.equal(f.pushed.length, 0);
});

test('actual primary:set human branch keeps its existing explicit UI route outside an actor context', t => {
  const f = mainFixture(t);
  assert.equal(f.primary('worker').human, true);
  assert.equal(f.humanPrimaryCalls(), 1);
  assert.equal(f.audits[0].decision, 'human');
  assert.equal(f.saves.length, 0);
});

require('./role-label-renderer.test');

test('fresh renderer snapshot cannot move an AG-UI Bot to cloud or rewrite its retained host pin', t => {
  const initial = initialState(), bot = initial.bots.find(value => value.id === 'worker');
  Object.assign(bot, { executionLocation: 'local', nodeHostId: 'retained-pin', harness: 'agui:0123456789abcdef', model: '', agent: null,
    executorBinding: { schema: 1, executorId: 'agui:0123456789abcdef', transport: 'agui', model: '', connectionId: '0123456789abcdef', connectionRevision: 1, revision: 0, generation: 0 } });
  const f = mainFixture(t, initial), incoming = copy(f.context.currentState);
  incoming.bots.find(value => value.id === 'worker').executionLocation = 'node';
  incoming.bots.find(value => value.id === 'worker').nodeHostId = 'injected-host';
  const result = f.context.saveRendererState(incoming); assert.equal(result.ok, true);
  const after = f.context.botById('worker'); assert.equal(after.executionLocation, 'local'); assert.equal(after.nodeHostId, 'retained-pin');
});
