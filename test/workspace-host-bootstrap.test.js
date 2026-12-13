'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const os = require('node:os');
const test = require('node:test');
const source = path.resolve(__dirname, '..');
const req = createRequire(path.join(source, 'main.js'));
const text = fs.readFileSync(path.join(source, 'main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(source, 'renderer/index.html'), 'utf8');
const functions = [];
function extract(code, name) {
  const begin = code.search(new RegExp('(?:async )?function ' + name + '\\('));
  assert(begin >= 0, name);
  const end = code.indexOf('\n}', begin) + 2;
  assert(end > begin);
  const fn = code.slice(begin, end);
  functions.push({ name, line: code.slice(0, begin).split('\n').length, sha256: crypto.createHash('sha256').update(fn).digest('hex') });
  return fn;
}
const save = extract(text, 'saveRendererState');
const replace = extract(text, 'replaceCurrentState');
const orgGetter = extract(text, 'getOrgWorkspaceService');
const uwGetter = extract(text, 'getUnifiedWorkspaceService');
const normalizer = extract(fs.readFileSync(path.join(source, 'src/desktop-tools.js'), 'utf8'), 'normalizePrimary');
const seed = extract(renderer, 'seed'), ensureData = extract(renderer, 'ensureData');
const wrapper = text.slice(text.indexOf('  const saveBotState = store.save.bind(store);'), text.indexOf('  agentPluginManager = await openAgentPluginManager', text.indexOf('  const saveBotState = store.save.bind(store);')));
const { Store } = req('./src/store');
const { primaryIdentity } = req('./src/primary-identity');
const orgText = fs.readFileSync(path.join(source, 'src/org-workspace-service.js'), 'utf8');
const orgReq = createRequire(path.join(source, 'src/org-workspace-service.js'));
const boundary = Object.assign(new Error('Valid identity reached org store boundary (intentionally no Org profile created)'), { code: 'PROBE_STORE_BOUNDARY' });
const orgModule = { exports: {} };
vm.runInThisContext('(function(require,module,exports,__filename,__dirname){' + orgText + '\n})', { filename: path.join(source, 'src/org-workspace-service.js') })(
  id => id === './org-memory-store' ? { ...orgReq(id), openOrgMemoryStore: async () => { throw boundary; } } : orgReq(id),
  orgModule, orgModule.exports, path.join(source, 'src/org-workspace-service.js'), path.join(source, 'src'));
function create(name, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bootstrap-' + name + '-'));
  const events = [];
  const store = new Store(dir);
  const context = vm.createContext({ console, structuredClone, Object, Array, Set, Map, JSON, Promise,
    currentState: { bots: [] }, store, app: { getPath: () => dir }, path,
    orgWorkspaceServicePromise: null, orgWorkspaceService: null, unifiedWorkspaceServicePromise: null,
    gameSpaceServicePromise: null, gameSpaceService: null, gameRoomRecordingHostPromise: null, gameRoomRecordingHost: null,
    primaryIdentity, assertExecutionOpen() {}, profileWriteBlocked: false,
    settingsCommitContext: { assertCurrent() {}, current() { return null; } },
    assertOrgWorkspaceCompatibility: req('./src/meta-profile-host').assertOrgWorkspaceCompatibility,
    pruneMarketInstalled: req('./src/market-installed').pruneMarketInstalled,
    validBotId: req('./src/persistence').validBotId,
    protectExecutorState: req('./src/executor-state').protectExecutorState,
    mergeTaskResults: req('./src/state').mergeTaskResults,
    protectWorkspaceBindings: req('./src/agent-workspace-binding').protectWorkspaceBindings,
    ...req('./src/bot-settings-state'),
    normalizeHiddenBotIds: req('./src/bot-scope').normalizeHiddenBotIds,
    memorySummaryReceipts: new (req('./src/memory-summary').MemorySummaryReceipts)(),
    isDeepStrictEqual: require('node:util').isDeepStrictEqual,
    codexHomeRuntime: null, superterminalManager: {}, hardwareInputModes: null,
    botServiceManager: null, feishuManager: null, supervisor: null,
    syncReplySpeechContext() { events.push({ event: 'sync-reply', primary: context.currentState.primaryBotId }); if (options.notifyFailure) throw new Error('Probe notification failure'); },
    cancelInvalidToolRuns() {}, cancelDeletedBotTasks() {}, resetDeletedAgentSessions() {},
    sendWorkbench(channel) { events.push({ event: 'notification', channel }); },
    syncChannels() {}, screenManager: { sessions: new Map() }, screens: {}, remoteTaskProjection: { clear() {} }, remoteExecution: null,
    botById: id => context.currentState.bots.find(bot => bot.id === id),
    createOrgWorkspaceExecutor: () => ({ unsupportedReason: () => '' }),
    config: {}, botApiSettings() {}, agentSettings: {}, withBotActivity() {}, trackExecution() {}, settingsToolEvent() {},
    openOrgWorkspaceService(options) { events.push({ event: 'org-open', bots: options.getBots().map(bot => bot.id), primary: options.getPrimaryBotId() }); return orgModule.exports.openOrgWorkspaceService(options); }
  });
  const mainText = options.mainText || text;
  const selectedGetters = [extract(mainText, 'getOrgWorkspaceService'), extract(mainText, 'getUnifiedWorkspaceService'), extract(mainText, 'getGameSpaceService'), extract(mainText, 'getGameRoomRecordingHost')].join('\n');
  const helper = mainText.includes('function assertWorkspaceHostIdentityReady(') ? extract(mainText, 'assertWorkspaceHostIdentityReady') : '';
  vm.runInContext(normalizer + '\n' + replace + '\n' + save + '\n' + helper + '\n' + selectedGetters + '\n' + wrapper, context, { filename: 'actual-main-bodies.js' });
  if (options.saveFailure) context.store.save = () => ({ ok: false, code: 'PROBE_DISK_FAILURE' });
  function productDefault() {
    const c = vm.createContext({ state: { bots: [] }, now: Date.now, uid: () => 'bot_' + crypto.randomBytes(4).toString('hex'), tr: zh => zh, save() {} });
    vm.runInContext(seed + '\n' + ensureData + '\nensureData();', c);
    return structuredClone(c.state);
  }
  return { context, events, dir, productDefault, save(state) { context.input = state; return vm.runInContext('saveRendererState(input)', context); },
    org: () => vm.runInContext('getOrgWorkspaceService()', context), uw: () => vm.runInContext('getUnifiedWorkspaceService()', context),
    game: () => vm.runInContext('getGameSpaceService()', context), recording: () => vm.runInContext('getGameRoomRecordingHost()', context) };
}

function promises(t) { const c = t.context; return { org: !!c.orgWorkspaceServicePromise, uw: !!c.unifiedWorkspaceServicePromise, game: !!c.gameSpaceServicePromise, recording: !!c.gameRoomRecordingHostPromise }; }
async function failure(invoke) { try { await invoke(); return null; } catch (error) { return error; } }
function successAfterValidator(t) {
  const c = t.context, validate = c.openOrgWorkspaceService;
  const org = { state: () => ({ spaces: [], instances: [], primaryBotId: c.currentState.primaryBotId }) };
  c.openOrgWorkspaceService = async options => {
    try { await validate(options); } catch (error) { if (error !== boundary) throw error; }
    t.events.push({ event: 'org-validator-accepted-storage-intercepted' }); return org;
  };
  c.getTeamModeService = async () => ({ sourceSnapshot: () => ({ tasks: [] }) });
  c.threadExecutionProfiles = () => ({});
  c.sharedBotRuntimeGate = {};
  c.readTasks = () => [];
  c.UnifiedWorkspaceService = class { constructor(options) { this.options = options; t.events.push({ event: 'uw-constructor-stub' }); } state() { return this.options.getSnapshot('personal'); } };
  c.createGameRunner = () => { t.events.push({ event: 'game-runner-stub' }); return () => { throw new Error('Model execution forbidden'); }; };
  c.openGameSpaceService = options => { t.events.push({ event: 'game-open-stub' }); return { state: () => ({ ...options.organization.state(), halls: [] }) }; };
  c.require = createRequire(path.join(source, 'main.js'));
  c.__dirname = source;
  c.BrowserWindow = class { constructor() { throw new Error('Window creation forbidden'); } };
  c.ipcMain = { handle(channel) { t.events.push({ event: 'room-handler-registered', channel }); } };
  c.appRecordingService = () => ({ active: null, backend: { status: () => ({ supported: false, message: 'probe unavailable' }) } });
  c.capturePlugins = () => ({ status: () => ({ enabled: false }) });
  c.appearance = { view: () => ({}) };
}

// Exact main getter/save bodies and real persistence guards are exercised.
// Org's real validator stops at the first storage boundary; successful Org,
// Team, Game and UW persistence services are explicit stubs. These tests cover
// startup order and rejected-promise ownership, not full database/UI behavior.
// Keep each owned Store fixture so a failure leaves inspectable evidence.
for (const first of ['recording', 'game', 'org', 'uw']) {
  test(`early ${first} access is write-free and does not poison initialization after the first real save`, async t => {
    const f = create(first); successAfterValidator(f);
    t.diagnostic('Retained isolated Store fixture: ' + f.dir);
    const early = await failure(f[first]);
    assert.equal(early.code, 'ORG_HOST_NOT_READY');
    assert.deepEqual(promises(f), { org: false, uw: false, game: false, recording: false });
    assert.equal(f.events.length, 0, 'must not construct executor/storage or register room handlers before identity');
    assert.deepEqual(fs.readdirSync(f.dir), []);
    const generated = f.productDefault(), saved = f.save(generated);
    assert.equal(saved.ok, true);
    assert.equal(primaryIdentity(f.context.currentState).primaryBotId, generated.primaryBotId);
    assert.equal(f.context.store.load().primaryBotId, generated.primaryBotId);
    const org = await f.org(), uw = await f.uw(), game = await f.game(), room = await f.recording();
    assert.equal(org.state().primaryBotId, generated.primaryBotId);
    assert.equal(uw.state().bots[0].id, generated.primaryBotId);
    assert.equal(game.state().primaryBotId, generated.primaryBotId);
    assert.equal(room.status().ok, true);
    assert.equal(f.events.filter(event => event.event === 'org-open').length, 1);
  });
}

test('possibly durable Org failure remains authoritative when live state later becomes empty', async t => {
  const f = create('durable-failure'); t.diagnostic('Retained isolated Store fixture: ' + f.dir);
  assert.equal(f.save(f.productDefault()).ok, true);
  const original = await failure(f.org); assert.equal(original, boundary);
  const promise = f.context.orgWorkspaceServicePromise;
  f.context.currentState = { bots: [] };
  for (const invoke of [f.org, f.uw, f.game, f.recording]) assert.equal(await failure(invoke), original);
  assert.equal(f.context.orgWorkspaceServicePromise, promise);
  assert.equal(f.events.filter(event => event.event === 'org-open').length, 1);
});

test('an explicitly missing primary remains invalid instead of becoming a retryable startup state', async t => {
  const f = create('invalid-primary'); t.diagnostic('Retained isolated Store fixture: ' + f.dir);
  f.context.currentState = { bots: [], primaryBotId: 'bot_missing' };
  const original = await failure(f.org); assert.equal(original.code, 'ORG_INVALID_HOST');
  assert.equal(f.save(f.productDefault()).ok, true);
  assert.equal(await failure(f.org), original);
  assert.equal(f.events.filter(event => event.event === 'org-open').length, 1);
});

test('a previously cached UW failure is neither replaced by NOT_READY nor retried', async t => {
  const f = create('prior-uw'); t.diagnostic('Retained isolated Store fixture: ' + f.dir);
  const original = Object.assign(new Error('Prior workspace failure'), { code: 'PROBE_PRIOR_UW_FAILURE' });
  const promise = Promise.reject(original); promise.catch(() => {});
  f.context.unifiedWorkspaceServicePromise = promise;
  assert.equal(await failure(f.uw), original);
  assert.equal(f.context.unifiedWorkspaceServicePromise, promise);
  assert.equal(f.events.length, 0);
  assert.deepEqual(fs.readdirSync(f.dir), []);
});
