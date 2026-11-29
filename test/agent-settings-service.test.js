'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentSettingsService, SETTINGS_CAPABILITIES } = require('../src/agent-settings-service');
const { SETTINGS_CATALOG } = require('../src/agent-settings-catalog');
const { snapshotBotSettings } = require('../src/workspace-bot-instance');
const { defaultProfile } = require('../src/workspace-meta-profile');
const clone = value => structuredClone(value);
function error(code) { return Object.assign(new Error(code), { code }); }
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

function fixture(overrides = {}) {
  const state = { primaryBotId: 'owner', bots: ['owner', 'lead', 'shared', 'other'].map(id => ({ id, name: id,
    persona: 'PERSONA_' + id, memory: { profile: 'PRIVATE_MEMORY_' + id }, messages: ['PRIVATE_CHAT'],
    files: ['PRIVATE_FILE'], apiKey: 'DO_NOT_RETURN_KEY', agent: { token: 'DO_NOT_RETURN_LOGIN' } })) };
  const organization = { primaryBotId: 'owner', botIds: state.bots.map(bot => bot.id), spaces: [
    { id: 'A', name: 'Alpha', leaderBotId: 'lead', memberBotIds: ['lead', 'shared'], groupConversationId: 'group:A' },
    { id: 'B', name: 'Beta', leaderBotId: 'other', memberBotIds: ['other', 'shared', 'lead'], groupConversationId: 'group:B' }
  ] };
  const classes = new Map(state.bots.map(bot => [bot.id, { revision: 0, profile: snapshotBotSettings(bot) }]));
  const instances = new Map(); let counter = 0;
  for (const space of organization.spaces) for (const botId of space.memberBotIds) {
    counter++;
    instances.set(space.id + ':' + botId, { spaceId: space.id, botId,
      instanceId: 'instance_00000000-0000-4000-8000-' + String(counter).padStart(12, '0'),
      revision: 1, profile: clone(classes.get(botId).profile) });
  }
  const profiles = new Map(organization.spaces.map(space => [space.id, { revision: 0, profile: defaultProfile(space.name), bindings: {} }]));
  const prefs = { revision: 0, showProgress: true, chatHistorySide: 'left' }, writes = [], audits = [], approvals = [], pluginCalls = [], memories = [];
  const options = {
    getState: () => state, getOrganization: () => organization,
    readClass: botId => ({ ...clone(classes.get(botId)), memory: { profile: 'PRIVATE_MEMORY' }, apiKey: 'PRIVATE_KEY' }),
    updateClass: (request, ctx) => {
      ctx.assertAuthorized(); const old = classes.get(request.botId);
      if (old.revision !== request.expectedRevision) throw error('STALE_REVISION');
      const saved = { revision: old.revision + 1, profile: { ...old.profile, ...clone(request.patch) } };
      classes.set(request.botId, saved); writes.push(clone(request)); return clone(saved);
    },
    readInstance: request => clone(instances.get(request.spaceId + ':' + request.botId)),
    updateInstance: (request, ctx) => {
      ctx.assertAuthorized(); const key = request.spaceId + ':' + request.botId, old = instances.get(key);
      if (old.revision !== request.expectedRevision) throw error('STALE_REVISION');
      const saved = { ...old, revision: old.revision + 1, profile: { ...old.profile, ...clone(request.patch) } };
      instances.set(key, saved); writes.push(clone(request)); return clone(saved);
    },
    listInstances: () => clone([...instances.values()]),
    readWorkspace: request => clone(profiles.get(request.spaceId)),
    updateWorkspace: (request, ctx) => {
      ctx.assertAuthorized(); const old = profiles.get(request.spaceId);
      if (old.revision !== request.expectedRevision) throw error('STALE_REVISION');
      const saved = { revision: old.revision + 1, profile: request.patch, bindings: request.bindings || {} };
      profiles.set(request.spaceId, saved); writes.push(clone(request)); return clone(saved);
    },
    readPreferences: () => clone(prefs),
    updatePreferences: (request, ctx) => {
      ctx.assertAuthorized(); if (prefs.revision !== request.expectedRevision) throw error('STALE_REVISION');
      Object.assign(prefs, request.patch, { revision: prefs.revision + 1 }); writes.push(clone(request)); return clone(prefs);
    },
    loadSource: async () => ({ kind: 'bot-settings', profile: { name: 'Imported' },
      source: { kind: 'json', sha256: 'a'.repeat(64) }, ignoredFields: [] }),
    approve: async request => { approvals.push(clone(request)); return true; },
    audit: async event => { audits.push(clone(event)); },
    plugins: {
      getCatalog: () => [{ id: 'reviewed', modulePath: '/PRIVATE_MODULE', apiKey: 'PRIVATE_KEY' }],
      list: request => { pluginCalls.push(clone(request)); return { packages: [] }; },
      inspect: request => { pluginCalls.push(clone(request)); return { botId: request.botId, revision: 0, plugins: [] }; },
      configure: (request, ctx) => { ctx.assertAuthorized(); pluginCalls.push(clone(request)); return { ok: true, revision: 1 }; },
      install: (request, ctx) => { ctx.assertAuthorized(); pluginCalls.push(clone(request)); return { ok: true, enabled: false }; }
    },
    readMemory: (request, ctx) => { ctx.assertAuthorized(); memories.push(clone(request)); return [{ text: 'INSTANCE_ONLY' }]; },
    writeMemory: (request, ctx) => { ctx.assertAuthorized(); memories.push(clone(request)); return { ok: true, version: 1 }; },
    ownerAction: async () => ({ ok: true, apiKey: 'PRIVATE_KEY', token: 'PRIVATE_TOKEN', hasKey: true, configPath: '/PRIVATE_CONFIG' }),
    ...overrides
  };
  options.ownerAction.supportedActions ||= ['connections.list', 'connections.upsert', 'cli.list'];
  const service = createAgentSettingsService(options);
  return { options, service, state, organization, classes, instances, profiles, prefs, writes, audits, approvals, pluginCalls, memories,
    deps(botId, spaceId = null, mode = 'private') { return service.depsFor({ botId, spaceId, mode }); } };
}

test('primary edits a class and any instance without propagating class changes into existing instances', async () => {
  const f = fixture(), root = f.deps('owner');
  const beforeA = clone(f.instances.get('A:shared')), beforeB = clone(f.instances.get('B:shared'));
  const result = await root.settingsUpdate({ target: 'class', botId: 'shared', expectedRevision: 0, patch: { name: 'Class renamed', avatar: 'orbit' } });
  assert.equal(result.committed, true); assert.equal(result.revision, 1);
  assert.equal(f.classes.get('shared').profile.name, 'Class renamed');
  assert.deepEqual(f.instances.get('A:shared'), beforeA); assert.deepEqual(f.instances.get('B:shared'), beforeB);
  await root.settingsUpdate({ target: 'instance', botId: 'shared', spaceId: 'B', expectedRevision: 1, patch: { name: 'Only Beta' } });
  assert.equal(f.instances.get('B:shared').profile.name, 'Only Beta');
  assert.deepEqual(f.instances.get('A:shared'), beforeA);
});

test('leader edits only current-space member instances, including a class reused in another space', async () => {
  const f = fixture(), lead = f.deps('lead', 'A');
  await lead.settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 1, patch: { persona: 'ALPHA_BEHAVIOR', model: 'analysis-model' } });
  assert.equal(f.instances.get('A:shared').profile.persona, 'ALPHA_BEHAVIOR');
  assert.equal(f.instances.get('B:shared').profile.persona, 'PERSONA_shared');
  assert.equal(f.classes.get('shared').profile.persona, 'PERSONA_shared');
  await assert.rejects(lead.settingsRead({ target: 'class', botId: 'shared' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(lead.settingsUpdate({ target: 'instance', botId: 'shared', spaceId: 'B', expectedRevision: 1, patch: { name: 'Leak' } }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(lead.settingsRead({ target: 'instance', botId: 'owner' }), { code: 'SETTINGS_SCOPE_DENIED' });
});

test('ordinary Bot can edit self class or bound instance but cannot manage another member or global preferences', async () => {
  const f = fixture();
  await f.deps('shared').settingsUpdate({ target: 'class', expectedRevision: 0, patch: { style: 'brief' } });
  await f.deps('shared', 'A').settingsUpdate({ target: 'instance', expectedRevision: 1, patch: { color: '#abcdef' } });
  await assert.rejects(f.deps('shared').settingsRead({ target: 'instance', botId: 'shared', spaceId: 'A' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.deps('shared', 'A').settingsRead({ target: 'instance', botId: 'lead' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.deps('shared', 'A').settingsRead({ target: 'class' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.deps('shared').settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: { showProgress: false } }), { code: 'SETTINGS_SCOPE_DENIED' });
});

test('caller role, authority, scope mode and executable data cannot be supplied through tool arguments', async () => {
  const f = fixture(), dep = f.deps('shared', 'A');
  await assert.rejects(dep.settingsUpdate({ target: 'instance', botId: 'lead', expectedRevision: 1, patch: { name: 'No' }, callerRole: 'primary' }), { code: 'SETTINGS_INVALID' });
  await assert.rejects(dep.settingsRead({ target: 'instance', botId: 'shared', actor: { botId: 'owner' } }), { code: 'SETTINGS_INVALID' });
  const input = { target: 'instance', botId: 'shared', expectedRevision: 1, patch: {} };
  Object.defineProperty(input.patch, 'name', { enumerable: true, get() { throw Error('GETTER_RAN'); } });
  await assert.rejects(dep.settingsUpdate(input), { code: 'SETTINGS_INVALID' });
  await assert.rejects(dep.settingsUpdate({ target: 'instance', expectedRevision: 1, patch: JSON.parse('{"__proto__":{"primary":true}}') }), { code: 'SETTINGS_INVALID' });
  assert.equal(f.writes.length, 0);
});

test('reads are a settings projection and never reveal private Bot or login data', async () => {
  const f = fixture(), dep = f.deps('owner');
  const read = await dep.settingsRead({ target: 'class', botId: 'shared' });
  assert.equal(read.profile.persona, 'PERSONA_shared');
  const wire = JSON.stringify(read); assert(!/PRIVATE|DO_NOT_RETURN|memory|messages|files|apiKey|agent/.test(wire));
  const connection = await dep.settingsAction({ actionId: 'connections.list' });
  assert.deepEqual(connection, { ok: true, hasKey: true });
  assert.deepEqual(await dep.settingsPlugins({ action: 'catalog', target: 'class' }), [{ id: 'reviewed' }]);
});

test('CAS is checked before audit or writes and again after asynchronous authorization', async () => {
  const f = fixture();
  await assert.rejects(f.deps('lead', 'A').settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 0, patch: { name: 'Stale' } }), { code: 'STALE_REVISION' });
  assert.equal(f.writes.length, 0); assert.equal(f.audits.length, 0);
  const pending = deferred(), entered = deferred();
  f.options.approve = async () => { entered.resolve(); return pending.promise; };
  const op = f.deps('lead', 'A').settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 1, patch: { toolsEnabled: true } });
  await entered.promise; f.instances.get('A:shared').revision++; pending.resolve(true);
  await assert.rejects(op, { code: 'STALE_REVISION' }); assert.equal(f.writes.length, 0);
});

test('ordinary Bots cannot self elevate, and leader grants require a real host approval channel', async () => {
  const f = fixture();
  await assert.rejects(f.deps('shared', 'A').settingsUpdate({ target: 'instance', expectedRevision: 1, patch: { toolsEnabled: true } }), { code: 'SETTINGS_SCOPE_DENIED' });
  f.options.approve = undefined;
  await assert.rejects(f.deps('lead', 'A').settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 1, patch: { containerEnabled: true } }), { code: 'SETTINGS_APPROVAL_REQUIRED' });
  f.options.approve = async () => false;
  await assert.rejects(f.deps('lead', 'A').settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 1, patch: { containerEnabled: true } }), { code: 'SETTINGS_APPROVAL_DENIED' });
  assert.equal(f.instances.get('A:shared').profile.containerEnabled, false); assert.equal(f.writes.length, 0);
});

test('approved leader permission grant is scoped to a single instance and never alters class authority', async () => {
  const f = fixture();
  await f.deps('lead', 'A').settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 1, patch: { toolsEnabled: true } });
  assert.equal(f.approvals.length, 1); assert.equal(f.approvals[0].action, 'permissions.grant');
  assert.equal(f.instances.get('A:shared').profile.toolsEnabled, true);
  assert.equal(f.instances.get('B:shared').profile.toolsEnabled, false);
  assert.equal(f.classes.get('shared').profile.toolsEnabled, false);
  assert.equal(f.state.primaryBotId, 'owner');
});

test('leader change while source fetch is pending prevents the import from committing', async () => {
  const pending = deferred(), entered = deferred();
  const f = fixture({ loadSource: async () => { entered.resolve(); return pending.promise; } });
  const op = f.deps('lead', 'A').settingsImport({ target: 'instance', botId: 'shared', expectedRevision: 1, url: 'https://github.com/example/bot/blob/main/profile.json' });
  await entered.promise; f.organization.spaces[0].leaderBotId = 'shared';
  pending.resolve({ kind: 'bot-settings', profile: { name: 'Must not commit' } });
  await assert.rejects(op, { code: 'SETTINGS_SCOPE_DENIED' }); assert.equal(f.writes.length, 0);
});

test('membership revocation during a read does not return data from the former space', async () => {
  const pending = deferred(), entered = deferred();
  const f = fixture({ readInstance: async () => { entered.resolve(); return pending.promise; } });
  const op = f.deps('lead', 'A').settingsRead({ target: 'instance', botId: 'shared' });
  await entered.promise; f.organization.spaces[0].memberBotIds = ['shared'];
  pending.resolve({ revision: 1, profile: snapshotBotSettings({ name: 'OLD_PRIVATE_SETTINGS' }) });
  await assert.rejects(op, { code: 'SETTINGS_SCOPE_DENIED' });
});

test('approval cannot preserve a leader role that was revoked while the prompt was pending', async () => {
  const pending = deferred(), entered = deferred();
  const f = fixture({ approve: async () => { entered.resolve(); return pending.promise; } });
  const op = f.deps('lead', 'A').settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 1, patch: { toolsEnabled: true } });
  await entered.promise; f.organization.spaces[0].leaderBotId = 'shared'; pending.resolve(true);
  await assert.rejects(op, { code: 'SETTINGS_SCOPE_DENIED' }); assert.equal(f.writes.length, 0);
});

test('losing the manager role cannot turn an old approved grant into an ordinary self update', async () => {
  for (const who of ['lead', 'owner']) {
    const pending = deferred(), entered = deferred();
    const f = fixture({ approve: async () => { entered.resolve(); return pending.promise; } });
    const input = who === 'lead' ? { target: 'instance', expectedRevision: 1, patch: { toolsEnabled: true } }
      : { target: 'class', expectedRevision: 0, patch: { toolsEnabled: true } };
    const op = f.deps(who, who === 'lead' ? 'A' : null).settingsUpdate(input);
    await entered.promise;
    if (who === 'lead') f.organization.spaces[0].leaderBotId = 'shared';
    else { f.state.primaryBotId = 'lead'; f.organization.primaryBotId = 'lead'; }
    pending.resolve(true);
    await assert.rejects(op, { code: 'SETTINGS_SCOPE_DENIED' }); assert.equal(f.writes.length, 0);
  }
});

test('manager authority is also rechecked after audit awaits immediately before granting permissions', async () => {
  const f = fixture();
  f.options.audit = async event => { if (event.phase === 'intent') f.organization.spaces[0].leaderBotId = 'shared'; };
  await assert.rejects(f.deps('lead', 'A').settingsUpdate({ target: 'instance', expectedRevision: 1, patch: { containerEnabled: true } }), { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(f.writes.length, 0);
});

test('the plugin adapter receives a manager guard that fails after a late role change', async () => {
  const f = fixture();
  f.options.plugins.configure = async (request, ctx) => {
    f.organization.spaces[0].leaderBotId = 'shared'; ctx.assertAuthorized();
    f.pluginCalls.push(request); return { ok: true };
  };
  await assert.rejects(f.deps('lead', 'A').settingsPlugins({ action: 'configure', expectedRevision: null, plugins: [] }), { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(f.pluginCalls.length, 0);
});

test('source import uses target patch only, records source digest and cannot change permissions', async () => {
  const f = fixture();
  const result = await f.deps('lead', 'A').settingsImport({ target: 'instance', botId: 'shared', expectedRevision: 1, json: '{"schema":"example"}', sourceBotId: 'chosen' });
  assert.equal(result.committed, true); assert.equal(f.instances.get('A:shared').profile.name, 'Imported');
  assert.equal(f.instances.get('B:shared').profile.name, 'shared');
  assert(f.audits.some(event => event.sourceSha256 === 'a'.repeat(64)));
  f.options.loadSource = async () => ({ kind: 'bot-settings', profile: { name: 'Evil', toolsEnabled: true } });
  await assert.rejects(f.deps('owner').settingsImport({ target: 'class', botId: 'shared', expectedRevision: 0, json: '{}' }), { code: 'SETTINGS_IMPORT_PERMISSION' });
  assert.equal(f.classes.get('shared').profile.name, 'shared');
});

test('an index source returns a truthful next selection step and does not report a Bot change', async () => {
  const f = fixture({ loadSource: async () => ({ kind: 'dsh-index', indexUrl: 'https://raw.githubusercontent.com/example/index/main/index.json', source: { sha256: 'b'.repeat(64) } }) });
  const result = await f.deps('lead', 'A').settingsImport({ target: 'instance', botId: 'shared', expectedRevision: 1, url: 'https://github.com/example/index' });
  assert.equal(result.applied, false); assert.equal(result.requiresSelection, true); assert.equal(f.writes.length, 0);
});

test('Workspace Profile is readable by members and writable only by current leader or primary', async () => {
  const f = fixture(), member = f.deps('shared', 'A'), leader = f.deps('lead', 'A');
  const read = await member.settingsRead({ target: 'workspace' });
  assert.equal(read.profile.name, 'Alpha');
  const patch = { ...read.profile, goal: 'ALPHA_GOAL' };
  await assert.rejects(member.settingsUpdate({ target: 'workspace', expectedRevision: 0, patch }), { code: 'SETTINGS_SCOPE_DENIED' });
  await leader.settingsUpdate({ target: 'workspace', expectedRevision: 0, patch, bindings: {} });
  assert.equal(f.profiles.get('A').profile.goal, 'ALPHA_GOAL');
  assert.equal(f.profiles.get('B').profile.goal, '');
});

test('global preferences have strict fields and use their own revision without altering Bot settings', async () => {
  const f = fixture(), owner = f.deps('owner');
  assert.deepEqual(await owner.settingsRead({ target: 'preferences' }), { target: 'preferences', revision: 0, profile: { showProgress: true, chatHistorySide: 'left' } });
  await owner.settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: { showProgress: false, chatHistorySide: 'right' } });
  assert.equal(f.prefs.showProgress, false); assert.equal(f.prefs.revision, 1);
  await owner.settingsUpdate({ target: 'preferences', expectedRevision: 1, patch: { developerMode: true } });
  assert.equal((await owner.settingsRead({ target: 'preferences' })).profile.developerMode, true);
  assert.equal(f.prefs.revision, 2);
  await assert.rejects(owner.settingsUpdate({ target: 'preferences', expectedRevision: 2, patch: { developerMode: 'yes' } }), { code: 'SETTINGS_INVALID' });
  await assert.rejects(owner.settingsUpdate({ target: 'preferences', expectedRevision: 2, patch: { primaryBotId: 'shared' } }), { code: 'SETTINGS_INVALID' });
  assert.equal(f.state.primaryBotId, 'owner');
});

test('instance memory is private to the bound self and is never delivered in group or to a leader for another Bot', async () => {
  const f = fixture();
  const read = await f.deps('shared', 'A').settingsMemory({ action: 'read', query: 'topic', limit: 4 });
  assert.equal(read[0].text, 'INSTANCE_ONLY');
  assert.deepEqual(f.memories[0], { query: 'topic', limit: 4, botId: 'shared', spaceId: 'A', kind: 'bot-space' });
  await assert.rejects(f.deps('shared', 'A', 'group').settingsMemory({ action: 'read' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.deps('lead', 'A').settingsMemory({ action: 'read', botId: 'shared' }), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.deps('owner').settingsMemory({ action: 'read' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await f.deps('shared', 'B').settingsMemory({ action: 'write', text: 'B_ONLY' });
  assert.equal(f.memories.at(-1).spaceId, 'B');
  assert(!JSON.stringify(f.audits).includes('B_ONLY'));
});

test('plugin paths and caller roles are never model arguments, and remote installation requires approval', async () => {
  const f = fixture(), lead = f.deps('lead', 'A');
  await assert.rejects(lead.settingsPlugins({ action: 'configure', plugins: [], expectedRevision: null, rootDir: '/etc' }), { code: 'SETTINGS_INVALID' });
  await assert.rejects(lead.settingsPlugins({ action: 'install', target: 'instance', spaceId: 'B', expectedRevision: null }), { code: 'SETTINGS_SCOPE_DENIED' });
  f.options.approve = undefined;
  await assert.rejects(lead.settingsPlugins({ action: 'install', expectedRevision: null, indexUrl: 'https://example.com/index.json', packageName: 'pkg', version: '1.0.0' }), { code: 'SETTINGS_APPROVAL_REQUIRED' });
  assert.equal(f.pluginCalls.length, 0);
  f.options.approve = async () => true;
  await lead.settingsPlugins({ action: 'configure', expectedRevision: null, plugins: [{ id: 'reviewed', enabled: true, config: {} }] });
  assert.equal(f.pluginCalls[0].spaceId, 'A'); assert.equal(f.pluginCalls[0].botId, 'lead');
});

test('plugin writes use official SHA256 profile revisions or explicit null, never integer Bot revisions or blind writes', async () => {
  const f = fixture(), lead = f.deps('lead', 'A');
  for (const expectedRevision of [0, 1, '', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), undefined]) {
    const request = { action: 'configure', plugins: [], ...(expectedRevision === undefined ? {} : { expectedRevision }) };
    await assert.rejects(lead.settingsPlugins(request), { code: 'SETTINGS_INVALID' });
  }
  assert.equal(f.pluginCalls.length, 0);
  await lead.settingsPlugins({ action: 'configure', plugins: [], expectedRevision: null });
  await lead.settingsPlugins({ action: 'configure', plugins: [], expectedRevision: 'a'.repeat(64) });
  assert.equal(f.pluginCalls[0].expectedRevision, null);
  assert.equal(f.pluginCalls[1].expectedRevision, 'a'.repeat(64));
  await assert.rejects(lead.settingsPlugins({ action: 'install', indexUrl: 'https://example.com/index.json', packageName: 'pkg', version: '1.0.0' }), { code: 'SETTINGS_INVALID' });
  await assert.rejects(lead.settingsUpdate({ target: 'instance', expectedRevision: 'a'.repeat(64), patch: { name: 'No' } }), { code: 'SETTINGS_INVALID' });
});

test('capability registry is finite, paginated, and distinguishes unsupported host operations from denied authority', async () => {
  const f = fixture(), lead = f.deps('lead', 'A');
  assert.equal(new Set(SETTINGS_CAPABILITIES.map(item => item.id)).size, SETTINGS_CAPABILITIES.length);
  for (const definition of SETTINGS_CATALOG.filter(item => item.id.startsWith('magpie.'))) {
    const matches = SETTINGS_CAPABILITIES.filter(item => item.id === definition.id);
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0], { id: definition.id, domain: definition.domain, operation: definition.operation,
      sensitive: definition.sensitive, title: definition.title, access: 'primary', adapter: 'ownerAction' });
  }
  assert.deepEqual(SETTINGS_CAPABILITIES.find(item => item.id === 'magpie.install'), {
    id: 'magpie.install', domain: 'connections', operation: 'write', access: 'primary', adapter: 'ownerAction', sensitive: true
  });
  const read = await lead.settingsDescribe({ domain: 'bot' });
  assert(read.items.find(item => item.id === 'class.update').status === 'denied');
  assert(read.items.find(item => item.id === 'bot.create').status === 'unsupported');
  const root = await f.deps('owner').settingsDescribe({ domain: 'connections' });
  assert.equal(root.items.find(item => item.id === 'connections.upsert').status, 'requires-user');
  assert.equal(root.items.find(item => item.id === 'connections.list').status, 'allowed');
  assert.equal((await f.deps('owner').settingsDescribe({ limit: 1 })).items.length, 1);
  await assert.rejects(lead.settingsDescribe({ limit: 21 }), { code: 'SETTINGS_INVALID' });
});

test('owner actions only dispatch reviewed registry intents and recheck actual primary after async work', async () => {
  const entered = deferred(), pending = deferred();
  const f = fixture({ ownerAction: async () => { entered.resolve(); return pending.promise; } });
  const root = f.deps('owner');
  await assert.rejects(root.settingsAction({ actionId: 'state:save', args: {} }), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.deps('lead', 'A').settingsAction({ actionId: 'connections.list' }), { code: 'SETTINGS_SCOPE_DENIED' });
  const op = root.settingsAction({ actionId: 'connections.list' }); await entered.promise;
  f.state.primaryBotId = 'lead'; f.organization.primaryBotId = 'lead'; pending.resolve({ apiKey: 'NO_LEAK' });
  await assert.rejects(op, { code: 'SETTINGS_SCOPE_DENIED' });
});

test('describe does not claim a partially installed host adapter can perform an unavailable operation', async () => {
  const f = fixture({ plugins: { getCatalog: () => [] }, readClass: undefined });
  const plugin = await f.deps('owner').settingsDescribe({ domain: 'plugins' });
  assert.equal(plugin.items.find(item => item.id === 'plugins.catalog').status, 'allowed');
  assert.equal(plugin.items.find(item => item.id === 'plugins.install').status, 'unsupported');
  const bot = await f.deps('owner').settingsDescribe({ domain: 'bot' });
  assert.equal(bot.items.find(item => item.id === 'class.import').status, 'unsupported');
  assert.equal(bot.items.find(item => item.id === 'class.update').status, 'unsupported');
});

test('a missing organization is a valid class-only environment and does not create spaces on read', async () => {
  let calls = 0; const f = fixture({ getOrganization: () => { calls++; return null; } });
  const read = await f.deps('shared').settingsRead({ target: 'class' });
  assert.equal(read.botId, 'shared'); assert(calls > 0);
  await assert.rejects(f.deps('owner').settingsRead({ target: 'instance', botId: 'shared', spaceId: 'A' }), { code: 'SETTINGS_NOT_FOUND' });
});

test('failed audit intent prevents mutation, while post-commit audit failure returns an honest committed receipt', async () => {
  const f = fixture({ audit: async () => { throw error('EIO'); } });
  await assert.rejects(f.deps('shared').settingsUpdate({ target: 'class', expectedRevision: 0, patch: { name: 'Never saved' } }), { code: 'EIO' });
  assert.equal(f.writes.length, 0);
  f.options.audit = async event => { if (event.phase === 'committed') throw error('EIO'); };
  const result = await f.deps('shared').settingsUpdate({ target: 'class', expectedRevision: 0, patch: { name: 'Saved once' } });
  assert.equal(result.committed, true); assert.equal(result.auditWarning, true); assert.equal(f.writes.length, 1);
  assert.equal(f.classes.get('shared').profile.name, 'Saved once');
});

test('a role revoked by an asynchronous committing adapter yields committed receipt without stale configuration disclosure', async () => {
  const f = fixture(); const write = f.options.updateInstance;
  f.options.updateInstance = async (request, ctx) => {
    const result = write(request, ctx); f.organization.spaces[0].leaderBotId = 'shared'; return result;
  };
  const result = await f.deps('lead', 'A').settingsUpdate({ target: 'instance', botId: 'shared', expectedRevision: 1, patch: { name: 'Committed' } });
  assert.equal(result.committed, true); assert.equal(result.accessRevoked, true); assert.equal(result.readbackRequired, true);
  assert(!Object.hasOwn(result, 'profile')); assert.equal(f.instances.get('A:shared').profile.name, 'Committed');
});

test('target discovery paginates actual class/space/instance destinations without crossing the actor workspace', async () => {
  const f = fixture();
  const all = async deps => {
    let offset = 0; const rows = [];
    do { const page = await deps.settingsDescribe({ domain: 'targets', offset });
      assert(page.items.length <= 5); rows.push(...page.items); offset = page.nextOffset;
    } while (offset !== null);
    return rows;
  };
  const primary = await all(f.deps('owner'));
  assert(primary.some(row => row.target === 'class' && row.botId === 'shared'));
  assert(primary.some(row => row.target === 'instance' && row.spaceId === 'B' && row.botId === 'shared'));
  const leader = await all(f.deps('lead', 'A'));
  assert(leader.some(row => row.target === 'instance' && row.botId === 'shared'));
  assert(leader.every(row => row.spaceId === 'A' && row.target !== 'class'));
  const self = await all(f.deps('shared', 'A'));
  assert(self.filter(row => row.target === 'instance').every(row => row.botId === 'shared'));
  assert.doesNotMatch(JSON.stringify(primary), /PRIVATE_|PERSONA_|DO_NOT_RETURN/);
});
