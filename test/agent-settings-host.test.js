'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { defaultProfile } = require('../src/workspace-meta-profile');
const copy = value => structuredClone(value);
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-settings-host-'));
  let state = { primaryBotId: 'brain', showProgress: true, bots: ['brain', 'lead', 'worker'].map(id => ({ id, name: id,
    persona: 'ROLE_' + id, harness: 'legacy', memory: { profile: 'CLASS_PRIVATE' }, messages: ['CLASS_PRIVATE_CHAT'],
    skills: [{ id: 'evidence', name: 'Evidence', desc: 'Cite sources.' }] })) };
  const service = await openOrgWorkspaceService({ home: path.join(home, 'org-workspaces'),
    getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId, runText: overrides.runText || (async () => ({ text: 'OK' })) });
  const A = service.createSpace({ name: 'Alpha', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'] }).spaces.at(-1);
  const B = service.createSpace({ name: 'Beta', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'] }).spaces.at(-1);
  let organization = service.organizationSnapshot();
  const commits = [], approvals = [], pluginCalls = [], acknowledgements = [];
  const wrapped = Object.assign({}, service, { acknowledgeConfiguration(...args) { acknowledgements.push(copy(args)); return service.acknowledgeConfiguration(...args); } });
  const pluginManager = {
    catalogView() { return { revision: 1, plugins: [{ id: 'reviewed' }] }; },
    getCatalog() { return [{ id: 'reviewed', bundlePath: '/HOST_ONLY_MODULE' }]; },
    async list(args) { pluginCalls.push(['list', args]); return { plugins: [] }; },
    async inspect(args) { pluginCalls.push(['inspect', args]); return { revision: null, plugins: [] }; },
    async configure(args, options) { pluginCalls.push(['configure', args]); await options.assertCurrent(); return { ok: true, committed: true, revision: 'a'.repeat(64), allowedTools: ['reviewed_tool'] }; },
    async install(args, options) { pluginCalls.push(['install', args]); for (const phase of ['prepare', 'admit', 'commit']) {
      if (!await options.authorize({ phase, packageName: args.packageName, version: args.version, indexSha256: 'b'.repeat(64),
        ...(args.workbench && phase === 'admit' ? { inspectRunsPluginCode: true, bundleSha256: 'c'.repeat(64) } : {}),
      })) throw Object.assign(new Error('denied'), { code: 'PLUGIN_APPROVAL_REQUIRED' });
    } return { ok: true, admitted: true, enabled: false }; },
    async getConfiguration(args) { pluginCalls.push(['getConfiguration', args]); return { plugins: [{ id: 'reviewed', enabled: true }], capabilityIds: null }; },
    async ensureConfiguration(args) { pluginCalls.push(['ensureConfiguration', args]); return { ok: true, allowedTools: ['reviewed_tool'] }; }
  };
  const hostOptions = { home, getState: () => state, commitState(next, ctx) { ctx.assertAuthorized(); state = copy(next); commits.push(copy(next)); return { ok: true }; },
    getOrganization: () => organization, getWorkspaceService: async () => wrapped, pluginManager,
    approve: async detail => { approvals.push(copy(detail)); return true; }, ...overrides };
  const host = createAgentSettingsHost(hostOptions);
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, service, wrapped, host, hostOptions, A, B, commits, pluginCalls, approvals, acknowledgements, pluginManager,
    get state() { return state; }, set state(value) { state = value; }, get organization() { return organization; },
    deps(id = 'brain', spaceId = null, ctx = {}) { return host.depsFor({ botId: id, spaceId, mode: 'private' }, ctx); } };
}

test('host commits class and preference revisions and imports skills without private state', async t => {
  const f = await fixture(t), deps = f.deps();
  const read = await deps.settingsRead({ target: 'class', botId: 'worker' });
  assert.equal(read.revision, 0); assert.equal(read.profile.skills[0].desc, 'Cite sources.');
  assert(!JSON.stringify(read).includes('CLASS_PRIVATE'));
  assert.deepEqual((await deps.settingsRead({ target: 'preferences' })).profile, { showProgress: true,
    showBotInteractions: true, showToolDetails: false, developerMode: false, chatHistorySide: 'left', companionMode: 'natural', boardLayout: 'grid',
    sidebarViews: ['bots', 'projects'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'focused', botRoleLabels: {} });
  const a = copy(f.service.instance({ spaceId: f.A.id, botId: 'worker' }));
  await deps.settingsUpdate({ target: 'class', botId: 'worker', expectedRevision: 0, patch: { name: 'New class' } });
  await assert.rejects(deps.settingsUpdate({ target: 'class', botId: 'worker', expectedRevision: 0, patch: { name: 'Stale' } }), { code: 'STALE_REVISION' });
  assert.deepEqual(f.service.instance({ spaceId: f.A.id, botId: 'worker' }), a);
  await deps.settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: { showProgress: false } });
  assert.equal(f.state.settingsPreferencesRevision, 1); assert.equal(f.state.showProgress, false);
  const reopened = createAgentSettingsHost(f.hostOptions).depsFor({ botId: 'brain', spaceId: null });
  assert.equal((await reopened.settingsRead({ target: 'preferences' })).revision, 1);
  await deps.settingsImport({ target: 'class', botId: 'worker', expectedRevision: 1, json: { schema: 'openbot.bot-settings/1',
    profile: { skills: [{ id: 'research', name: 'Research', desc: 'Check competing hypotheses.' }] } } });
  assert.equal(f.state.bots.find(bot => bot.id === 'worker').skills[0].id, 'research');
});

test('real workspace adapters save only the selected instance and retain omitted role bindings', async t => {
  const f = await fixture(t), lead = f.deps('lead', f.A.id, { runId: 'trusted-run' });
  const before = f.service.instance({ spaceId: f.A.id, botId: 'worker' });
  await lead.settingsUpdate({ target: 'instance', botId: 'worker', expectedRevision: before.revision, patch: { persona: 'ALPHA_ONLY' } });
  assert.equal(f.service.instance({ spaceId: f.A.id, botId: 'worker' }).profile.persona, 'ALPHA_ONLY');
  assert.equal(f.service.instance({ spaceId: f.B.id, botId: 'worker' }).profile.persona, 'ROLE_worker');
  assert.equal(f.state.bots.find(bot => bot.id === 'worker').persona, 'ROLE_worker');
  const profile = { ...defaultProfile('Alpha'), roles: [{ id: 'research', name: 'Research', instructions: '' }] };
  await lead.settingsUpdate({ target: 'workspace', expectedRevision: 0, patch: profile, bindings: { research: 'worker' } });
  await lead.settingsUpdate({ target: 'workspace', expectedRevision: 1, patch: { ...profile, goal: 'New goal' } });
  assert.deepEqual(f.service.profile({ spaceId: f.A.id }).bindings, { research: 'worker' });
  await assert.rejects(lead.settingsUpdate({ target: 'instance', spaceId: f.B.id, botId: 'worker', expectedRevision: 1, patch: { name: 'Cross-space' } }), { code: 'SETTINGS_SCOPE_DENIED' });
});

test('a tool cancellation can shorten the host lifetime but cannot revive an already canceled turn', async t => {
  const f = await fixture(t), hostAbort = new AbortController(), toolAbort = new AbortController();
  const deps = f.deps('brain', null, { signal: hostAbort.signal });
  toolAbort.abort();
  await assert.rejects(deps.settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: { showProgress: false } },
    { signal: toolAbort.signal }), { code: 'ABORTED' });
  hostAbort.abort();
  await assert.rejects(deps.settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: { showProgress: false } },
    { signal: new AbortController().signal, runId: 'fake' }), { code: 'ABORTED' });
  assert.equal(f.commits.length, 0);
});

test('async host guard rechecks role changes and tool context cannot replace trusted execution context', async t => {
  const f = await fixture(t), gate = deferred(); let reached = false;
  const deps = f.deps('lead', f.A.id, { runId: 'trusted', hostBeforeCommit: async () => { reached = true; await gate.promise; } });
  const current = f.service.instance({ spaceId: f.A.id, botId: 'worker' });
  const pending = deps.settingsUpdate({ target: 'instance', botId: 'worker', expectedRevision: current.revision, patch: { name: 'Must not save' } },
    { runId: 'model-fake', hostBeforeCommit: () => true, signal: new AbortController().signal });
  while (!reached) await new Promise(resolve => setImmediate(resolve));
  f.organization.spaces.find(space => space.id === f.A.id).leaderBotId = 'worker'; gate.resolve();
  await assert.rejects(pending, { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(f.service.instance({ spaceId: f.A.id, botId: 'worker' }).profile.name, 'worker');
  let receiptRun;
  const own = f.deps('worker', f.A.id, { runId: 'trusted', hostBeforeCommit: () => true });
  const save = f.wrapped.saveInstance;
  f.wrapped.saveInstance = (args, caller) => { receiptRun = caller.runId; return save(args, caller); };
  await own.settingsUpdate({ target: 'instance', expectedRevision: current.revision, patch: { name: 'Own name' } }, { runId: 'fake' });
  assert.equal(receiptRun, 'trusted');
});

test('plugin adapter selects fixed canonical roots, strips target fields and reviews concrete installation', async t => {
  const f = await fixture(t), lead = f.deps('lead', f.A.id, { runId: 'run-plugin' });
  await lead.settingsPlugins({ action: 'catalog' });
  const listed = await lead.settingsPlugins({ action: 'list', indexUrl: 'https://example.test/index.json', packageName: 'reviewed' });
  assert.deepEqual(listed.plugins, []);
  assert.deepEqual(Object.keys(f.pluginCalls.find(call => call[0] === 'list')[1]).sort(), ['indexUrl', 'packageName', 'signal']);
  await lead.settingsPlugins({ action: 'configure', botId: 'worker', expectedRevision: null, plugins: [{ id: 'reviewed' }] });
  const request = f.pluginCalls.find(call => call[0] === 'configure')[1];
  const instance = f.service.instance({ spaceId: f.A.id, botId: 'worker' });
  assert.equal(request.rootDir, path.join(f.home, 'org-workspaces/executors/workspace-instances', instance.instanceId));
  assert.equal(request.botId, 'worker'); assert.equal(request.target, undefined); assert.equal(request.spaceId, undefined);
  assert.equal(f.acknowledgements.at(-1)[0], 'run-plugin');
  await f.deps().settingsPlugins({ action: 'inspect', target: 'class', botId: 'worker' });
  assert.equal(f.pluginCalls.at(-1)[1].rootDir, path.join(f.home, 'dsh'));
  const result = await lead.settingsPlugins({ action: 'install', botId: 'worker', expectedRevision: null,
    indexUrl: 'https://example.test/index.json', packageName: 'reviewed', version: '1.2.3', id: 'reviewed',
    capabilities: [{ id: 'review', title: 'Review', tools: ['reviewed_tool'] }],
    workbench: { panels: [{ id: 'panel', title: 'Review', capabilityId: 'review',
      actions: [{ id: 'review', title: 'Review', tool: 'reviewed_tool' }] }] },
  });
  assert.equal(result.admitted, true); assert.equal(result.enabled, false);
  const install = f.pluginCalls.find(call => call[0] === 'install')[1];
  assert.equal(install.rootDir, undefined); assert.equal(install.expectedRevision, undefined);
  assert(f.approvals.some(detail => detail.action === 'plugins.install.prepare' && detail.indexSha256 === 'b'.repeat(64)));
  assert(f.approvals.some(detail => detail.action === 'plugins.install.inspect' && detail.bundleSha256 === 'c'.repeat(64)));
  const publicCatalog = await lead.settingsPlugins({ action: 'catalog' });
  assert(!JSON.stringify(publicCatalog).includes('HOST_ONLY_MODULE'));
});

test('runtime preparation carries declarations to a conversation root and leaves absent profiles absent', async t => {
  const f = await fixture(t), record = f.service.instance({ spaceId: f.A.id, botId: 'worker' });
  const bot = f.service.effectiveBot(f.A.id, 'worker'), scope = { orgSpaceId: f.A.id, botId: 'worker', mode: 'private', conversationId: 'private:test' };
  const rootDir = path.join(f.home, 'org-workspaces/executors/org-text-sessions/conversation');
  let canonicalRevision = 'c'.repeat(64);
  f.pluginManager.inspect = async args => { f.pluginCalls.push(['inspect', args]); return { revision: canonicalRevision }; };
  const prepared = await f.host.prepareWorkspaceRuntime({ bot, scope, rootDir });
  assert.deepEqual(prepared.allowedPluginTools, ['reviewed_tool']); assert.equal(prepared.getPluginCatalog()[0].id, 'reviewed');
  const canonical = f.pluginCalls.find(call => call[0] === 'getConfiguration')[1];
  assert.equal(canonical.rootDir, path.join(f.home, 'org-workspaces/executors/workspace-instances', record.instanceId));
  const compiled = f.pluginCalls.find(call => call[0] === 'ensureConfiguration')[1];
  assert.equal(compiled.rootDir, rootDir); assert.deepEqual(Object.keys(compiled.configuration).sort(), ['capabilityIds', 'plugins']);
  await prepared.guardCanonical(); canonicalRevision = 'd'.repeat(64);
  await assert.rejects(prepared.guardCanonical(), { code: 'SETTINGS_CONFIGURATION_CHANGED' });
  canonicalRevision = null; f.pluginManager.getConfiguration = async () => null; f.pluginCalls.length = 0;
  const absent = await f.host.prepareWorkspaceRuntime({ bot, scope, rootDir });
  assert.deepEqual(absent.allowedPluginTools, []); assert(!f.pluginCalls.some(call => call[0] === 'ensureConfiguration'));
  canonicalRevision = 'e'.repeat(64);
  await assert.rejects(absent.guardCanonical(), { code: 'SETTINGS_CONFIGURATION_CHANGED' });
  await assert.rejects(f.host.prepareWorkspaceRuntime({ bot: { ...bot, workspaceInstanceRevision: 999 }, scope, rootDir }), { code: 'SETTINGS_SCOPE_DENIED' });
});

test('host refuses unknown connections and execution drivers before class or instance persistence', async t => {
  const f = await fixture(t, { config: { view: () => ({ profiles: [{ id: 'known', apiKey: 'PRIVATE_CONNECTION_KEY' }] }) } });
  const deps = f.deps(), own = f.deps('worker', f.A.id);
  for (const patch of [{ providerId: 'missing' }, { harness: 'imaginary-driver' }]) {
    await assert.rejects(deps.settingsUpdate({ target: 'class', botId: 'worker', expectedRevision: 0, patch }),
      { code: patch.providerId ? 'SETTINGS_CONNECTION_UNKNOWN' : 'SETTINGS_DRIVER_UNKNOWN' });
    await assert.rejects(own.settingsUpdate({ target: 'instance', expectedRevision: 1, patch }),
      { code: patch.providerId ? 'SETTINGS_CONNECTION_UNKNOWN' : 'SETTINGS_DRIVER_UNKNOWN' });
  }
  assert.equal(f.commits.length, 0); assert.equal(f.service.instance({ spaceId: f.A.id, botId: 'worker' }).revision, 1);
  await deps.settingsUpdate({ target: 'class', botId: 'worker', expectedRevision: 0, patch: { providerId: 'known', harness: 'dsh' } });
  const read = await deps.settingsRead({ target: 'class', botId: 'worker' });
  assert.equal(read.profile.providerId, 'known'); assert(!JSON.stringify(read).includes('PRIVATE_CONNECTION_KEY'));
  await own.settingsUpdate({ target: 'instance', expectedRevision: 1, patch: { providerId: '', harness: 'pi' } });
  assert.equal(f.service.instance({ spaceId: f.A.id, botId: 'worker' }).profile.harness, 'pi');
});

test('plugin configuration advances the exact target settings revision and aborts that instances old run', async t => {
  const gate = deferred(), calls = [];
  const f = await fixture(t, { runText: async input => { calls.push(input); await gate.promise; return { text: 'old turn result' }; } });
  const first = f.service.send({ spaceId: f.A.id, botId: 'worker', mode: 'private', requestId: 'plugin-run-A', text: 'A' });
  const second = f.service.send({ spaceId: f.B.id, botId: 'worker', mode: 'private', requestId: 'plugin-run-B', text: 'B' });
  while (calls.length < 2) await new Promise(resolve => setImmediate(resolve));
  const beforeA = f.service.instance({ spaceId: f.A.id, botId: 'worker' });
  const result = await f.deps('lead', f.A.id).settingsPlugins({ action: 'configure', botId: 'worker', expectedRevision: null, plugins: [] });
  assert.equal(result.settingsStampApplied, true); assert.equal(result.settingsRevision, beforeA.revision + 1);
  assert.equal(f.service.instance({ spaceId: f.B.id, botId: 'worker' }).revision, 1);
  assert.equal(calls.find(input => input.scope.orgSpaceId === f.A.id).signal.aborted, true);
  assert.equal(calls.find(input => input.scope.orgSpaceId === f.B.id).signal.aborted, false);
  gate.resolve(); await Promise.all([f.service.wait(first.runId), f.service.wait(second.runId)]);
  const classBefore = (await f.deps().settingsRead({ target: 'class', botId: 'worker' })).revision;
  const classResult = await f.deps().settingsPlugins({ action: 'configure', target: 'class', botId: 'worker', expectedRevision: null, plugins: [] });
  assert.equal(classResult.settingsRevision, classBefore + 1);
  assert.equal(f.state.bots.find(bot => bot.id === 'worker').settingsRevision, classBefore + 1);
});

test('a committed plugin change remains committed if late authority or revision stamping fails', async t => {
  const f = await fixture(t), lead = f.deps('lead', f.A.id);
  f.pluginManager.configure = async (_args, options) => {
    await options.assertCurrent(); f.organization.spaces.find(space => space.id === f.A.id).leaderBotId = 'worker';
    return { ok: true, committed: true, revision: 'a'.repeat(64) };
  };
  const revoked = await lead.settingsPlugins({ action: 'configure', botId: 'worker', expectedRevision: null, plugins: [] });
  assert.equal(revoked.committed, true); assert.equal(revoked.readbackRequired, true);
  assert.equal(f.service.instance({ spaceId: f.A.id, botId: 'worker' }).revision, 1);
  f.organization.spaces.find(space => space.id === f.A.id).leaderBotId = 'lead';
  f.pluginManager.configure = async (_args, options) => { await options.assertCurrent(); return { ok: true, committed: true, revision: 'b'.repeat(64) }; };
  f.wrapped.saveInstance = () => { throw Object.assign(new Error('private disk information'), { code: 'EIO' }); };
  const unconfirmed = await lead.settingsPlugins({ action: 'configure', botId: 'worker', expectedRevision: null, plugins: [] });
  assert.equal(unconfirmed.committed, true); assert.equal(unconfirmed.settingsStampApplied, false);
  assert.equal(unconfirmed.readbackRequired, true); assert.equal(unconfirmed.stampError, 'EIO');
  assert(!JSON.stringify(unconfirmed).includes('private disk information'));
});

test('private memory only reads and revises own bot-space records and acknowledges the durable write', async t => {
  const f = await fixture(t), args = { spaceId: f.A.id, botId: 'worker' };
  f.service.memory({ ...args, command: { type: 'remember', record: { id: 'own', kind: 'bot-space', text: 'OWN_ALPHA' } } });
  f.service.memory({ ...args, command: { type: 'remember', record: { id: 'global-own', kind: 'bot', text: 'GLOBAL_PRIVATE' } } });
  f.service.memory({ ...args, command: { type: 'remember', record: { id: 'space-shared', kind: 'space', text: 'SHARED_ALPHA' } } });
  f.service.memory({ ...args, spaceId: f.B.id, command: { type: 'remember', record: { id: 'own-beta', kind: 'bot-space', text: 'OWN_BETA' } } });
  const own = f.deps('worker', f.A.id, { runId: 'memory-run' });
  assert.deepEqual((await own.settingsMemory({ action: 'read' })).map(item => item.id), ['own']);
  assert.deepEqual(await own.settingsMemory({ action: 'read', query: 'no match' }), []);
  await assert.rejects(own.settingsMemory({ action: 'write', id: 'space-shared', expectedVersion: 1, text: 'Cannot widen access' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(own.settingsMemory({ action: 'write', id: 'own-beta', expectedVersion: 1, text: 'Cannot cross scenes' }), { code: 'SETTINGS_SCOPE_DENIED' });
  const revised = await own.settingsMemory({ action: 'write', id: 'own', expectedVersion: 1, text: 'OWN_ALPHA_REVISED' });
  assert.equal(revised.memory.version, 2); assert.equal(revised.memory.text, 'OWN_ALPHA_REVISED');
  const saved = await own.settingsMemory({ action: 'write', text: 'A new private observation' });
  assert.equal(saved.memory.kind, 'bot-space'); assert.equal(saved.memory.orgSpaceId, f.A.id);
  assert(!JSON.stringify(saved).includes('GLOBAL_PRIVATE')); assert(!JSON.stringify(saved).includes('SHARED_ALPHA'));
  assert.equal(f.acknowledgements.at(-1)[0], 'memory-run');
  const group = f.host.depsFor({ botId: 'worker', spaceId: f.A.id, mode: 'group' });
  await assert.rejects(group.settingsMemory({ action: 'read' }), { code: 'SETTINGS_SCOPE_DENIED' });
});
test('authorized agents edit own cosmetic role labels, global preferences remain primary-only',async t=>{
 const f=await fixture(t);const worker=f.deps('worker');const described=await worker.settingsDescribe();assert(described.profileFields.includes('roleLabelOverrides'));assert.equal(described.displayLabels.botField,'roleLabelOverrides');assert.equal(described.displayLabels.displayOnly,true);const before=f.state.bots.find(b=>b.id==='worker');
 await worker.settingsUpdate({target:'class',botId:'worker',expectedRevision:0,patch:{roleLabelOverrides:{member:{en:'Specialist'}}}});
 assert.equal(f.state.bots.find(b=>b.id==='worker').roleLabelOverrides.member.en,'Specialist');assert.equal(f.state.primaryBotId,'brain');assert.equal(f.state.bots.find(b=>b.id==='worker').permissionRevision,before.permissionRevision);
 await assert.rejects(worker.settingsUpdate({target:'preferences',expectedRevision:0,patch:{botRoleLabels:{member:{en:'Everyone'}}}}));
 await f.deps('brain').settingsUpdate({target:'preferences',expectedRevision:0,patch:{botRoleLabels:{member:{en:'Global'}}}});
 assert.equal((await f.deps('brain').settingsRead({target:'preferences'})).profile.botRoleLabels.member.en,'Global');
 await worker.settingsUpdate({target:'class',botId:'worker',expectedRevision:1,patch:{roleLabelOverrides:null}});assert.deepEqual(f.state.bots.find(b=>b.id==='worker').roleLabelOverrides,{});
});
test('space label presentation inherits live class edits; explicit instance labels remain local',async t=>{
 const f=await fixture(t),primary=f.deps();
 await primary.settingsUpdate({target:'class',botId:'worker',expectedRevision:0,patch:{roleLabelOverrides:{member:{en:'Class one'}}}});
 assert.equal(f.service.state().instances.find(x=>x.spaceId===f.A.id&&x.botId==='worker').roleLabelOverrides.member.en,'Class one');
 await primary.settingsUpdate({target:'class',botId:'worker',expectedRevision:1,patch:{roleLabelOverrides:{member:{en:'Class two'}}}});
 assert.equal(f.service.state().instances.find(x=>x.spaceId===f.A.id&&x.botId==='worker').roleLabelOverrides.member.en,'Class two');
 const revision=f.service.instance({spaceId:f.A.id,botId:'worker'}).revision;
 await f.deps('worker',f.A.id).settingsUpdate({target:'instance',botId:'worker',expectedRevision:revision,patch:{roleLabelOverrides:{member:{en:'Local'}}}});
 const state=f.service.state();assert.equal(state.instances.find(x=>x.spaceId===f.A.id&&x.botId==='worker').roleLabelOverrides.member.en,'Local');assert.equal(state.instances.find(x=>x.spaceId===f.B.id&&x.botId==='worker').roleLabelOverrides.member.en,'Class two');
 await f.deps('worker',f.A.id).settingsUpdate({target:'instance',botId:'worker',expectedRevision:revision+1,patch:{roleLabelOverrides:null}});assert.equal(f.service.state().instances.find(x=>x.spaceId===f.A.id&&x.botId==='worker').roleLabelOverrides.member.en,'Class two');
});
