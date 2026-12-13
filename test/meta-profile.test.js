'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SCHEMA, MAX_BOTS, MAX_PROFILES, exportProfile, validateProfile, planImport } = require('../src/meta-profile');
const { effectiveBotPermissions } = require('../src/bot-permissions');

const copy = value => JSON.parse(JSON.stringify(value));
const api = (extra = {}) => ({ id: 'api_main', name: '私有模型', baseUrl: 'https://models.example/v1/',
  model: 'api-model', apiKey: 'SECRET_SOURCE_API', apiKeyMasked: 'SECRET_MASK', hasKey: true, envKey: 'SECRET_ENV', ...extra });
const bot = (extra = {}) => ({ id: 'brain', name: 'HarvisBrain', title: '组织主脑', section: '研究组',
  color: '#67b9dc', avatar: 'orbit', persona: '先查明事实，再整理结论。', model: 'm'.repeat(160), providerId: 'api_main',
  harness: 'pi', temperature: 0.4, toolsEnabled: false, containerEnabled: false, permissionRevision: 99,
  skills: [{ id: 'research', name: '调研', desc: '比较证据' }],
  agent: { id: 'codex', name: 'Codex', transport: 'cli', model: 'gpt-fixture', command: 'SECRET_COMMAND', installed: true, sessionId: 'SECRET_SESSION' },
  channels: { telegram: { connected: true, token: 'SECRET_CHANNEL', allowlist: ['SECRET_USER'] }, weixin: { connected: true, session: 'SECRET_WECHAT' } },
  executionLocation: 'node', nodeHostId: 'node_source', originHost: { hostId: 'reported_windows', platform: 'win32', name: '工作电脑', token: 'SECRET_HOST', home: '/SECRET/PATH' },
  memory: { profile: 'SECRET_LEARNED_MEMORY', journal: [{ text: 'SECRET_JOURNAL', ts: 1 }] },
  summary: { text: 'SECRET_SUMMARY' }, messages: [{ role: 'user', text: 'SECRET_CHAT' }],
  files: [{ name: 'SECRET_FILE', content: 'SECRET_BYTES', path: '/SECRET/FILE' }],
  runtimeHealth: 'SECRET_HEALTH', draft: 'SECRET_DRAFT', apiKey: 'SECRET_BOT_KEY', createdAt: 42, ...extra });
const state = (extra = {}) => ({ version: 6, bots: [bot()], primaryBotId: 'brain', activeId: 'brain', orgMinimal: true,
  showProgress: false, showToolDetails: true, showBotInteractions: false, chatHistorySide: 'right',
  companionMode: 'quiet', configOpen: false, view: 'board', boardLayout: 'stack',
  sidebarViews: ['bots', 'projects', 'files'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'focused',
  workspacePerspectiveExperiment: false,
  boardDrafts: { brain: 'SECRET_BOARD_DRAFT' }, boardCanvas: { 'SECRET_LAYOUT': {} },
  shared: { skills: [{ id: 'shared_research', name: '共享调研', desc: '引用证据' }], files: [{ name: 'SECRET_SHARED_FILE', content: 'SECRET_SHARED_BYTES' }] }, ...extra });
const config = (extra = {}) => ({ profiles: [api()], activeProfileId: 'api_main', apiKey: 'SECRET_LEGACY',
  baseUrl: 'https://legacy.example/v1', node: { url: 'https://SECRET_NODE', token: 'SECRET_NODE_TOKEN' },
  vaultDir: '/SECRET/VAULT', summaryModel: 'local-summary', ...extra });
const exported = (st = state(), cfg = config(), opts = {}) => exportProfile(st, cfg, {
  appVersion: '0.9.9', platform: 'darwin', arch: 'arm64', device: '测试 Mac', ...opts });
const empty = () => ({ bots: [], primaryBotId: null, shared: { files: [], skills: [] } });
const frozen = value => {
  Object.freeze(value);
  if (value && typeof value === 'object') Object.values(value).forEach(item => { if (item && typeof item === 'object' && !Object.isFrozen(item)) frozen(item); });
  return value;
};

test('optional hidden collection migrates mapped Bot IDs while preserving receiver preferences and old v1 imports', () => {
  const source = state({ bots: [bot(), bot({ id: 'worker', name: 'Worker', agent: null })], hiddenBotIds: ['worker', 'brain', 'missing', 'worker'] });
  const profile = exported(source);
  assert.deepEqual(profile.preferences.hiddenBotIds, ['worker']);
  assert.equal(validateProfile(profile).ok, true);
  const receiver = state({ hiddenBotIds: ['worker'], bots: [bot(), bot({ id: 'worker', name: 'Existing worker' })] });
  const before = copy(receiver);
  const imported = planImport(profile, receiver, config());
  assert.equal(imported.ok, true);
  assert.notEqual(imported.report.botIdMap.worker, 'worker');
  assert.deepEqual(imported.state.hiddenBotIds, ['worker', imported.report.botIdMap.worker]);
  assert.deepEqual(imported.state.bots.slice(0, 2), receiver.bots);
  assert.deepEqual(receiver, before);
  const optOut = planImport(profile, receiver, config(), { applyPreferences: false });
  assert.equal(optOut.ok, true); assert.deepEqual(optOut.state.hiddenBotIds, ['worker']);
  const oldV1 = copy(profile); delete oldV1.preferences.hiddenBotIds;
  assert.equal(validateProfile(oldV1).ok, true);
  const legacy = planImport(oldV1, receiver, config());
  assert.equal(legacy.ok, true); assert.deepEqual(legacy.state.hiddenBotIds, ['worker']);
  assert.equal(Object.hasOwn(exported().preferences, 'hiddenBotIds'), false, 'no-hidden exports preserve the old v1 preference shape');
});

test('legacy profiles hide only new unused Claude Code and Pi executors', () => {
  const source = exported(state({ bots: [
    bot({ agent: null }), bot({ id: 'codex-worker', name: 'Codex', messages: [] }),
    bot({ id: 'claude-worker', name: 'Worker', agent: { id: 'claude', name: 'Claude Code', transport: 'cli' }, messages: [], summary: null }),
    bot({ id: 'pi-worker', name: 'Pi', agent: { id: 'pi', name: 'Pi', transport: 'cli' }, messages: [], summary: null }),
    bot({ id: 'developer', name: 'Claude Code and Pi', agent: null, messages: [] }),
  ] }));
  assert.deepEqual(source.preferences.hiddenBotIds, ['claude-worker', 'pi-worker']);
  delete source.preferences.hiddenBotIds;
  const current = state({ bots: [bot({ agent: null }), bot({ id: 'claude-worker', name: 'Existing Claude' }),
    bot({ id: 'hidden-local', name: 'Hidden local' })], hiddenBotIds: ['hidden-local'] });
  const result = planImport(source, current, config(), { useImportedPrimary: false, applyPreferences: false });
  assert.equal(result.ok, true, result.message);
  const hidden = [result.report.botIdMap['claude-worker'], result.report.botIdMap['pi-worker']];
  assert.notEqual(hidden[0], 'claude-worker');
  assert.deepEqual(result.report.importedHiddenBotIds, hidden);
  assert.deepEqual(result.state.hiddenBotIds, ['hidden-local', ...hidden]);
  assert.equal(result.state.bots.find(b => b.id === hidden[0]).agent.id, 'claude');
  assert.equal(result.state.primaryBotId, 'brain');
  assert.equal(result.state.bots.length, 8);
});

test('Meta Profile records an empty visibility choice for used executors without exporting history', () => {
  const sourceState = state({ bots: [bot(),
    bot({ id: 'used-claude', name: 'Used Claude', agent: { id: 'claude-code', name: 'Claude Code', transport: 'cli' }, summary: null }),
    bot({ id: 'used-pi', name: 'Used Pi', agent: { id: 'pi', name: 'Pi', transport: 'cli' }, messages: [],
      summary: { upTo: 4, text: 'PRIVATE_COMPACTED_CHAT' } }),
  ] });
  const source = exported(sourceState);
  assert.deepEqual(source.preferences.hiddenBotIds, []);
  assert.doesNotMatch(JSON.stringify(source), /SECRET_CHAT|PRIVATE_COMPACTED_CHAT/);
  assert.deepEqual(planImport(source, empty(), {}).state.hiddenBotIds, []);
  sourceState.bots[1].messages = [];
  sourceState.hiddenBotIds = [];
  assert.deepEqual(exported(sourceState).preferences.hiddenBotIds, []);
  sourceState.bots.push(bot({ id: 'codex-worker', name: 'Codex BOT' }));
  sourceState.hiddenBotIds = ['codex-worker'];
  const explicit = exported(sourceState);
  assert.deepEqual(planImport(explicit, empty(), {}).state.hiddenBotIds, ['codex-worker']);
  assert.deepEqual(planImport(explicit, empty(), {}, { applyPreferences: false }).state.hiddenBotIds, []);
  assert.deepEqual(planImport(explicit, empty(), {}, { applyPreferences: false, applyImportedVisibility: true }).state.hiddenBotIds, ['codex-worker']);
});

test('hidden collection rejects malformed, unknown, duplicate and primary references before import', () => {
  const profile = exported(state({ bots: [bot(), bot({ id: 'worker', name: 'Worker' })] }));
  const sparse = new Array(1), extra = ['worker']; extra.unexpected = 'worker';
  for (const bad of [null, 'worker', ['missing'], ['brain'], ['worker', 'worker'], sparse, extra, Array(501).fill('worker'), ['__proto__']]) {
    const invalid = copy(profile); invalid.preferences.hiddenBotIds = bad;
    assert.equal(validateProfile(invalid).ok, false);
    assert.equal(planImport(invalid, empty(), {}).ok, false);
  }
});

test('blank Harness bindings resolve the exporting host default explicitly', () => {
  const source = state({ bots: [bot({ harness: '' })] });
  assert.equal(exported(source).bots[0].harness, 'dsh');
  assert.equal(exported(source, config(), { defaultHarness: 'pi' }).bots[0].harness, 'pi');
  assert.equal(exported(source, config(), { defaultHarness: 'legacy' }).bots[0].harness, 'legacy');
  assert.equal(exported(state(), config(), { defaultHarness: 'legacy' }).bots[0].harness, 'pi');
  const profile = exported(source); profile.bots[0].harness = '';
  assert.equal(validateProfile(profile).ok, false);
});

test('default DSH and explicit Pi round trip as known Harness choices', () => {
  const source = state({ bots: [bot({ harness: '' }), bot({ id: 'optional_pi', name: 'Optional Pi', harness: 'pi' })] });
  const profile = exported(source, config(), { defaultHarness: undefined });
  assert.deepEqual(profile.bots.map(value => value.harness), ['dsh', 'pi']);
  const result = planImport(profile, empty(), {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.bots.map(value => value.harness), ['dsh', 'pi']);
  assert.deepEqual(result.report.harnessesRequired, [{ id: 'dsh', known: true }, { id: 'pi', known: true }]);
  assert.deepEqual(exported(result.state, result.configData).bots.map(value => value.harness), ['dsh', 'pi']);
});

test('configuration round trip preserves actual Bot fields, explicit primary and all display preferences', () => {
  const source = state({ bots: [bot({ id: 'worker', name: 'ScoutBot', toolsEnabled: true, containerEnabled: true }), bot()] });
  const profile = exported(source);
  assert.equal(profile.schema, SCHEMA);
  assert.equal(profile.mode, 'config');
  assert.deepEqual(validateProfile(profile), { ok: true });
  assert.equal(profile.bots[1].model.length, 160, 'the legacy Fleet 120-character limit must not truncate Meta Profile');
  const result = planImport(profile, empty(), {});
  assert.equal(result.ok, true);
  assert.equal(result.state.primaryBotId, result.report.botIdMap.brain);
  assert.equal(result.state.activeId, result.state.primaryBotId);
  const added = result.state.bots[1], original = profile.bots[1];
  for (const key of ['name', 'title', 'section', 'avatar', 'color', 'persona', 'model', 'harness', 'temperature', 'agent', 'skills', 'toolsEnabled', 'containerEnabled']) assert.deepEqual(added[key], original[key], key);
  for (const [key, value] of Object.entries(profile.preferences)) assert.deepEqual(result.state[key], value, key);
  assert.deepEqual(result.state.shared.skills, source.shared.skills);
  assert.equal(result.configData.activeProfileId, result.report.providerIdMap.api_main);
  assert.equal(result.report.counts.screenEnabled, 2, 'primary role grants screen even with configured flag false');
  assert.equal(result.report.counts.containerEnabled, 2);
  assert.equal(result.report.primaryChanged, true);
});

test('dedicated secrets, learned state, files, command paths and runtime health never enter export', () => {
  const profile = exported();
  assert.equal(JSON.stringify(profile).includes('SECRET_'), false);
  assert.deepEqual(profile.bots[0].channels, ['telegram', 'weixin']);
  for (const key of ['messages', 'files', 'memory', 'summary', 'permissionRevision', 'createdAt', 'draft', 'runtimeHealth']) assert.equal(Object.hasOwn(profile.bots[0], key), false, key);
  assert.deepEqual(Object.keys(profile.profiles[0]).sort(), ['baseUrl', 'id', 'model', 'name']);
  assert.deepEqual(profile.source, { platform: 'darwin', arch: 'arm64', device: '测试 Mac' });
  assert.equal(profile.bots[0].originHost.platform, 'win32', 'exporting Mac must not rewrite reported Bot provenance');
  assert.equal(profile.bots[0].originHost.hostId, 'reported_windows');
  assert.deepEqual(Object.keys(profile.shared), ['skills']);
});

test('v1 exports only the Harness choice and rejects imported private DSH/runtime/plugin/workbench fields', () => {
  const privateFields = {
    dshRuntimeRoot: '/SECRET_DSH_RUNTIME', dshRuntimeModule: '/SECRET_DSH_MODULE',
    dshNodeExecutable: '/SECRET_DSH_NODE', dshPluginCatalog: [{ id: 'private', modulePath: '/SECRET_PLUGIN_MODULE' }],
    dshProfile: { botId: 'brain', homeDir: '/SECRET_PROFILE' }, dsh: { profile: 'SECRET_DSH_STATE' },
    privateDsh: { token: 'SECRET_DSH_TOKEN' }, profile: { session: 'SECRET_PROFILE_STATE' },
    configuration: { plugins: ['SECRET_PRIVATE_PLUGIN'] }, envDir: '/SECRET_ENV_DIR', profileDir: '/SECRET_PROFILE_DIR',
    homeDir: '/SECRET_HOME', dshHome: '/SECRET_DSH_HOME', workDir: '/SECRET_WORK',
    plugins: [{ id: 'SECRET_PLUGIN', config: { key: 'SECRET_PLUGIN_CONFIG' } }],
    capabilities: ['SECRET_CAPABILITY'], workbench: { title: 'SECRET_WORKBENCH' },
    sessions: ['SECRET_SESSION'], sessionId: 'SECRET_SESSION_ID'
  };
  const profile = exported(state({ bots: [bot({ harness: 'dsh', ...privateFields })], dsh: privateFields }), config({ dsh: privateFields }));
  assert.equal(profile.bots[0].harness, 'dsh');
  assert.equal(JSON.stringify(profile).includes('SECRET_'), false);
  for (const [key, value] of Object.entries(privateFields)) {
    assert.equal(Object.hasOwn(profile.bots[0], key), false, key);
    const imported = copy(profile); imported.bots[0][key] = value;
    assert.equal(validateProfile(imported).ok, false, key);
    const planned = planImport(imported, empty(), {});
    assert.equal(planned.ok, false, key);
    assert.equal(Object.hasOwn(planned, 'state'), false, key);
  }
  for (const target of ['profile', 'provider', 'shared']) {
    const imported = copy(profile);
    (target === 'profile' ? imported : target === 'provider' ? imported.profiles[0] : imported.shared).dsh = privateFields;
    assert.equal(validateProfile(imported).ok, false, target);
  }
});

test('privacy promise does not pretend to scrub arbitrary user-entered prose', () => {
  const profile = exported(state({ bots: [bot({ persona: 'User pasted sk-USER_ENTERED_TEXT in a persona.' })] }));
  assert.match(profile.bots[0].persona, /sk-USER_ENTERED_TEXT/);
  assert.equal(profile.profiles[0].apiKey, undefined);
});

test('new imports have no chat, learned memory, files, active channel or old host authority', () => {
  const result = planImport(exported(), empty(), {});
  assert.equal(result.ok, true);
  const added = result.state.bots[0];
  assert.deepEqual(added.messages, []); assert.deepEqual(added.files, []);
  assert.deepEqual(added.memory, { profile: '', journal: [] }); assert.equal(added.summary, null);
  assert.equal(added.permissionRevision, 0);
  assert.equal(added.executionLocation, 'local'); assert.equal(added.nodeHostId, '');
  assert.equal(added.bindingHint, undefined);
  assert.deepEqual(added.channels, { telegram: { connected: false }, weixin: { connected: false } });
  assert.deepEqual(result.report.bindingHints, [{ sourceBotId: 'brain', botId: 'brain', executionLocation: 'node', nodeHostId: 'node_source', active: false }]);
  assert.equal(result.configData.node, undefined);
});

test('same API ID and origin never borrow receiving credentials; every source profile imports', () => {
  const profile = exported(state(), config({ profiles: [api(), api({ id: 'unused', name: '未使用配置', baseUrl: 'https://other.example/v1' })] }));
  const receiving = state({ bots: [bot({ id: 'local', name: 'LocalBot', providerId: '', memory: { profile: 'keep', journal: [] } })], primaryBotId: 'local', activeId: 'local' });
  const receivingConfig = config({ profiles: [api({ apiKey: 'LOCAL_CREDENTIAL' })], apiKey: 'LOCAL_LEGACY', node: { url: 'https://local-node.example', token: 'LOCAL_NODE_TOKEN' } });
  const result = planImport(profile, receiving, receivingConfig);
  assert.equal(result.ok, true);
  assert.deepEqual(result.configData.profiles[0], receivingConfig.profiles[0]);
  assert.equal(result.configData.profiles[1].id, 'api_main-2');
  assert.equal(result.configData.profiles[1].apiKey, '');
  assert.equal(result.configData.profiles[2].id, 'unused'); assert.equal(result.configData.profiles[2].apiKey, '');
  assert.equal(result.state.bots[1].providerId, 'api_main-2');
  assert.equal(result.configData.activeProfileId, receivingConfig.activeProfileId);
  assert.equal(result.configData.apiKey, 'LOCAL_LEGACY');
  assert.deepEqual(result.configData.node, receivingConfig.node);
  assert.deepEqual(result.state.bots[0], receiving.bots[0]);
  assert.equal(result.report.credentialsRequired.length, 2);
});

test('Bot collisions and reserved orphan IDs make new identities without reattaching private data', () => {
  const profile = exported();
  const receiving = state({ bots: [bot({ id: 'brain', name: 'HarvisBrain' })] });
  const result = planImport(profile, receiving, config(), { reservedBotIds: ['brain-2', 'brain-3'] });
  assert.equal(result.ok, true);
  assert.equal(result.report.botIdMap.brain, 'brain-4');
  assert.equal(result.state.bots[1].id, 'brain-4'); assert.equal(result.state.bots[1].name, 'HarvisBrain 2');
  assert.equal(result.state.primaryBotId, 'brain-4');
  assert.deepEqual(result.state.bots[0], receiving.bots[0]);
  assert.equal(result.state.bots[1].channels.telegram.connected, false);
  assert.deepEqual(result.state.bots[1].files, []);
  const absent = planImport(profile, empty(), {}, { reservedBotIds: ['brain'] });
  assert.equal(absent.report.botIdMap.brain, 'brain-2');
});

test('collision suffixes remain valid at the maximum Bot and API ID lengths', () => {
  const botId = 'b'.repeat(80), profileId = 'p'.repeat(64);
  const st = state({ bots: [bot({ id: botId, providerId: profileId })], primaryBotId: botId });
  const cfg = config({ profiles: [api({ id: profileId })], activeProfileId: profileId });
  const result = planImport(exported(st, cfg), st, cfg);
  assert.equal(result.ok, true);
  assert.equal(result.state.bots[1].id.length, 80);
  assert.equal(result.configData.profiles[1].id.length, 64);
  assert.match(result.state.bots[1].id, /-2$/);
  assert.match(result.configData.profiles[1].id, /-2$/);
});

test('preserve-primary preference keeps local role; flags are preserved and effective permissions derived', () => {
  const receiving = state({ bots: [bot({ id: 'local' })], primaryBotId: 'local', activeId: 'local', showBotInteractions: true });
  const profile = exported(state({ bots: [bot({ toolsEnabled: false, containerEnabled: true })] }));
  const result = planImport(profile, receiving, config(), { useImportedPrimary: false, applyPreferences: false });
  assert.equal(result.ok, true);
  assert.equal(result.state.primaryBotId, 'local'); assert.equal(result.state.activeId, 'local');
  assert.equal(result.state.showBotInteractions, true); assert.equal(result.report.preferencesApplied, false);
  assert.equal(result.report.primaryChanged, false);
  assert.deepEqual(effectiveBotPermissions(result.state, 'brain'), { manageBots: false, container: true, screen: false, desktop: false });
  assert.equal(result.state.bots[1].toolsEnabled, false); assert.equal(result.state.bots[1].containerEnabled, true);
  assert.equal(result.state.bots[1].permissionRevision, 0);
});

test('empty Bot provider resolves to named source active profile and never receiving default', () => {
  const profile = exported(state({ bots: [bot({ providerId: '' })] }));
  assert.equal(profile.bots[0].providerId, 'api_main');
  const result = planImport(profile, state({ bots: [bot({ id: 'local', providerId: '' })], primaryBotId: 'local' }), config({ activeProfileId: 'local_default' }));
  assert.equal(result.ok, true);
  assert.equal(result.state.bots[1].providerId, 'api_main-2');
  assert.equal(result.configData.activeProfileId, 'local_default');
});

test('receiving dangling provider references remain unresolved instead of binding an imported definition', () => {
  const receiving = state({ bots: [bot({ id: 'local', providerId: 'api_main' })], primaryBotId: 'local' });
  const result = planImport(exported(), receiving, { activeProfileId: 'api_main' });
  assert.equal(result.ok, true);
  assert.equal(result.report.providerIdMap.api_main, 'api_main-2');
  assert.equal(result.state.bots[0].providerId, 'api_main');
  assert.equal(result.configData.activeProfileId, 'api_main');
  assert.equal(result.configData.profiles.some(value => value.id === 'api_main'), false);
});

test('provenance validation treats JSON key ordering as insignificant', () => {
  const profile = exported();
  profile.bots[0].originHost = Object.fromEntries(Object.entries(profile.bots[0].originHost).reverse());
  assert.equal(validateProfile(profile).ok, true);
});

test('legacy defaults become explicit metadata from safe caller input; no environment or raw legacy lookup', () => {
  const profile = exported(state({ bots: [bot({ providerId: '' }), bot({ id: 'worker', name: 'Worker', providerId: '' })] }), config({ profiles: [], activeProfileId: '' }),
    { defaultProvider: { baseUrl: 'https://safe-default.example/v1/', model: 'legacy-model', apiKey: 'SECRET_DEFAULT_IGNORED' } });
  assert.equal(profile.profiles.length, 1);
  assert.deepEqual(profile.profiles[0], { id: 'legacy-default', name: '默认 API', baseUrl: 'https://safe-default.example/v1', model: 'legacy-model' });
  assert.equal(profile.bots[0].providerId, 'legacy-default'); assert.equal(profile.bots[1].providerId, 'legacy-default');
  assert.equal(profile.activeProfileId, 'legacy-default');
  assert.equal(JSON.stringify(profile).includes('SECRET'), false);
  const noCallerDefault = exported(state({ bots: [bot({ providerId: '' })] }), config({ profiles: [], activeProfileId: '' }));
  assert.equal(noCallerDefault.profiles[0].baseUrl, '', 'unknown runtime default cannot borrow the raw stored legacy endpoint');
});

test('missing cloud provider stays unresolved, including missing active ID; there is no fallback', () => {
  const profile = exported(state({ bots: [bot({ providerId: 'node_unconfigured_123' })] }), config({ profiles: [], activeProfileId: 'missing_active' }));
  assert.deepEqual(profile.profiles.map(value => [value.id, value.baseUrl]), [['missing_active', ''], ['node_unconfigured_123', '']]);
  const result = planImport(profile, empty(), {});
  assert.equal(result.ok, true);
  assert.equal(result.state.bots[0].providerId, 'node_unconfigured_123');
  assert.equal(result.configData.profiles.find(value => value.id === 'node_unconfigured_123').baseUrl, '');
  assert.equal(result.report.unresolvedProviders.length, 2);
  assert.equal(result.report.needsSetup, true);
});

test('unknown Harness and Agent identifiers are preserved as setup requirements, with no executable payload', () => {
  const profile = exported(state({ bots: [bot({ harness: 'future-driver', agent: { id: 'future_agent', name: 'Future', transport: 'acp' } })] }));
  const result = planImport(profile, empty(), {});
  assert.equal(result.ok, true);
  assert.equal(result.state.bots[0].harness, 'future-driver');
  assert.deepEqual(result.report.harnessesRequired, [{ id: 'future-driver', known: false }]);
  assert.deepEqual(result.report.agentsRequired, [{ id: 'future_agent', transport: 'acp' }]);
  assert.equal(result.state.bots[0].agent.installed, undefined);
  assert.equal(result.state.bots[0].agent.command, undefined);
});

test('explicit primary can be absent and is never inferred from first Bot or HarvisBrain name', () => {
  const profile = exported(state({ primaryBotId: null }));
  const result = planImport(profile, empty(), {});
  assert.equal(result.ok, false); assert.equal(result.code, 'META_PROFILE_PRIMARY_REQUIRED');
  assert.match(result.message, /明确选择主 Bot/);
  assert.equal(Object.hasOwn(result, 'state'), false);
  const receiving = state({ bots: [bot({ id: 'local' })], primaryBotId: 'local' });
  const withLocalPrimary = planImport(profile, receiving, {});
  assert.equal(withLocalPrimary.ok, true); assert.equal(withLocalPrimary.state.primaryBotId, 'local');
  assert.equal(withLocalPrimary.report.importedPrimaryBotId, null);
  assert.deepEqual(effectiveBotPermissions(withLocalPrimary.state, 'brain'), { manageBots: false, container: false, screen: false, desktop: false });
  assert.throws(() => exported(state({ primaryBotId: 'missing' })), /主 Bot/);
});

test('unchecking source primary on empty destination is rejected before restart can grant the first Bot authority', () => {
  const result = planImport(exported(), empty(), {}, { useImportedPrimary: false });
  assert.equal(result.ok, false); assert.equal(result.code, 'META_PROFILE_PRIMARY_REQUIRED');
  assert.equal(Object.hasOwn(result, 'state'), false);
  const noBots = exported(state({ bots: [], primaryBotId: null }));
  const emptyResult = planImport(noBots, empty(), {}, { useImportedPrimary: false });
  assert.equal(emptyResult.ok, true); assert.equal(emptyResult.state.primaryBotId, null);
});

test('strict schema and recursive whitelists reject malicious fields and invalid values without partial plans', () => {
  const edits = [
    p => { p.schema = 'openbot.meta-profile/2'; },
    p => { p.schema = 'openbot.fleet/1'; },
    p => { p.bots[0].messages = []; },
    p => { p.bots[0].memory = { profile: 'private' }; },
    p => { p.profiles[0].apiKey = 'PRIVATE'; },
    p => { p.profiles[0].apiKeyMasked = 'PRIVATE'; },
    p => { p.bots[0].agent.command = 'rm -rf'; },
    p => { p.bots[0].channels = { telegram: { connected: true } }; },
    p => { p.bots[0].permissionRevision = 999; },
    p => { p.bots[0].toolsEnabled = 'true'; },
    p => { p.bots[0].temperature = 9; },
    p => { p.bots[0].providerId = ''; },
    p => { p.bots[0].providerId = 'unlisted'; },
    p => { p.bots[0].id = '../../private'; },
    p => { p.bots[0].id = '__proto__'; },
    p => { p.profiles[0].id = 'constructor'; },
    p => { p.profiles[0].baseUrl = 'https://user:password@example.com/v1'; },
    p => { p.profiles[0].baseUrl = 'https://example.com/v1?api_key=PRIVATE'; },
    p => { p.profiles[0].baseUrl = 'file:///private'; },
    p => { p.bots[0].originHost.token = 'PRIVATE'; },
    p => { p.shared.files = []; },
    p => { p.source.path = '/private'; },
    p => { p.preferences.extra = true; },
    p => { p.profiles.push(copy(p.profiles[0])); },
    p => { p.bots.push(copy(p.bots[0])); }
  ];
  for (const edit of edits) {
    const profile = exported(); edit(profile);
    const validation = validateProfile(profile), result = planImport(profile, empty(), {});
    assert.equal(validation.ok, false, String(edit)); assert.equal(result.ok, false, String(edit));
    assert.equal(Object.hasOwn(result, 'state'), false); assert.equal(Object.hasOwn(result, 'configData'), false);
  }
  const poisoned = exported();
  Object.assign(poisoned.bots[0], JSON.parse('{"__proto__":{"polluted":true}}'));
  assert.equal(validateProfile(poisoned).ok, false);
  assert.equal({}.polluted, undefined);
});

test('oversized known fields fail export explicitly instead of being silently truncated', () => {
  for (const extra of [{ name: 'a'.repeat(41) }, { model: 'm'.repeat(161) }, { title: 't'.repeat(81) },
    { persona: 'p'.repeat(8001) }, { temperature: NaN }, { toolsEnabled: 1 }, { avatar: '../secret' }, { channels: null }, { agent: [] },
    { skills: Array.from({ length: 31 }, (_, i) => ({ id: 's' + i, name: 'S', desc: '' })) }]) {
    assert.throws(() => exported(state({ bots: [bot(extra)] })), undefined, JSON.stringify(extra).slice(0, 100));
  }
});

test('Bot and API count caps include synthesized profiles and the entire merged destination', () => {
  const manyBots = Array.from({ length: MAX_BOTS }, (_, i) => bot({ id: 'b' + i, name: 'Bot ' + i }));
  const maxProfile = exported(state({ bots: manyBots, primaryBotId: 'b0' }));
  assert.equal(maxProfile.bots.length, MAX_BOTS);
  assert.equal(planImport(maxProfile, empty(), {}).ok, true);
  assert.equal(planImport(maxProfile, state({ bots: [bot({ id: 'local' })], primaryBotId: 'local' }), {}).ok, false);
  assert.throws(() => exported(state({ bots: manyBots.concat(bot({ id: 'overflow' })), primaryBotId: 'b0' })), /最多/);
  const profiles = Array.from({ length: MAX_PROFILES }, (_, i) => api({ id: 'p' + i }));
  const maxApi = exported(state({ bots: [bot({ providerId: 'p0' })] }), config({ profiles, activeProfileId: 'p0' }));
  assert.equal(maxApi.profiles.length, MAX_PROFILES);
  assert.equal(planImport(maxApi, empty(), {}).ok, true);
  assert.equal(planImport(maxApi, empty(), { profiles: [api({ id: 'local' })] }).ok, false);
  assert.throws(() => exported(state({ bots: [bot({ providerId: 'missing' })] }), config({ profiles, activeProfileId: 'p0' })), /最多/);
});

test('shared skills use collision copies while receiving private files and shared configuration survive', () => {
  const receiving = empty(); receiving.shared = { skills: [{ id: 'shared_research', name: '已有', desc: 'Keep' }], files: [{ name: 'private', content: 'local bytes' }], custom: 'keep' };
  const result = planImport(exported(), receiving, {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.shared.files, receiving.shared.files);
  assert.deepEqual(result.state.shared.skills[0], receiving.shared.skills[0]);
  assert.equal(result.state.shared.skills[1].id, 'shared_research-2');
  assert.equal(result.state.shared.custom, 'keep');
});

test('export, validation, successful planning and failed planning leave every input unchanged', () => {
  const source = frozen(state()), sourceConfig = frozen(config());
  const beforeSource = JSON.stringify(source), beforeConfig = JSON.stringify(sourceConfig);
  const profile = frozen(exported(source, sourceConfig));
  const receiving = frozen(state({ bots: [bot({ id: 'local' })], primaryBotId: 'local' })), receivingConfig = frozen(config());
  const beforeProfile = JSON.stringify(profile), beforeReceiving = JSON.stringify(receiving), beforeReceivingConfig = JSON.stringify(receivingConfig);
  assert.equal(validateProfile(profile).ok, true);
  assert.equal(planImport(profile, receiving, receivingConfig).ok, true);
  assert.equal(planImport(profile, receiving, receivingConfig, { reservedBotIds: ['../bad'] }).ok, false);
  assert.equal(JSON.stringify(source), beforeSource); assert.equal(JSON.stringify(sourceConfig), beforeConfig);
  assert.equal(JSON.stringify(profile), beforeProfile); assert.equal(JSON.stringify(receiving), beforeReceiving); assert.equal(JSON.stringify(receivingConfig), beforeReceivingConfig);
});

test('typed Bot tags round trip as configuration, never as space authority or task state', () => {
  const tags = [{ type: 'role', label: '设计师' }, { type: 'style', label: '创意' }, { type: 'skill', label: '制图' }, { type: 'custom', label: '候选' }];
  const profile = exported(state({ bots: [bot({ tags })], botMode: 'space', activeSpaceId: 'private_space' }));
  assert.deepEqual(profile.bots[0].tags, tags);
  assert.equal(profile.preferences.orgMinimal, false);
  assert.equal(JSON.stringify(profile).includes('private_space'), false);
  const imported = planImport(profile, empty(), {});
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.state.bots[0].tags, tags);
  assert.equal(imported.state.botMode, 'all'); assert.equal(imported.state.activeSpaceId, '');
  for (const invalid of [[{ type: 'space', label: 'private_space' }], [{ type: 'role', label: 'x', grant: 'admin' }], [tags[0], tags[0]]]) {
    const malicious = copy(profile); malicious.bots[0].tags = invalid;
    assert.equal(validateProfile(malicious).ok, false);
    assert.equal(planImport(malicious, empty(), {}).ok, false);
  }
  const jarvis = exported(state({ botMode: 'jarvis', orgMinimal: false }));
  assert.equal(jarvis.preferences.orgMinimal, true);
  const target = state({ botMode: 'space', activeSpaceId: 'old_space' });
  assert.equal(planImport(jarvis, target, config()).state.botMode, 'jarvis');
  assert.equal(planImport(jarvis, target, config(), { applyPreferences: false }).state.botMode, 'space');
});
test('optional global and per-BOT bilingual labels roundtrip without importing authority',()=>{
 const source=state({botRoleLabels:{primary:{zh:'总协调',en:'Coordinator'}},bots:[bot({roleLabelOverrides:{member:{en:'Specialist'}}})]});const profile=exported(source);assert.equal(profile.app,'Bot Studio');assert.equal(validateProfile(profile).ok,true);assert.deepEqual(profile.preferences.botRoleLabels,source.botRoleLabels);assert.deepEqual(profile.bots[0].roleLabelOverrides,source.bots[0].roleLabelOverrides);
 const imported=planImport(profile,empty(),{profiles:[]});assert.equal(imported.ok,true);assert.deepEqual(imported.state.botRoleLabels,source.botRoleLabels);assert.deepEqual(imported.state.bots[0].roleLabelOverrides,source.bots[0].roleLabelOverrides);
 const legacyAppProfile=copy(profile);legacyAppProfile.app='OpenBot';assert.equal(validateProfile(legacyAppProfile).ok,true);assert.equal(planImport(legacyAppProfile,empty(),{profiles:[]}).ok,true);
});
