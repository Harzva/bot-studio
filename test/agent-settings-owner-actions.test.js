'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OWNER_SETTING_CHANNELS, createOwnerSettingsActions } = require('../src/agent-settings-owner-actions');
const { protectRendererBotSettings } = require('../src/bot-settings-state');
const clone = value => structuredClone(value);
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function denied() { return Object.assign(new Error('revoked'), { code: 'SETTINGS_SCOPE_DENIED' }); }
function fixture(overrides = {}) {
  let state = { primaryBotId: 'owner', bots: [
    { id: 'owner', name: 'Owner', messages: [], memory: { profile: 'OWNER_PRIVATE', journal: [] } },
    { id: 'worker', name: 'Worker', persona: 'PRESERVE_PERSONA', toolsEnabled: false, containerEnabled: false,
      agent: { id: 'codex', auth: 'CLI_PRIVATE' }, messages: [{ role: 'user', text: 'CHAT_PRIVATE' }],
      memory: { profile: 'MEMORY_PRIVATE', journal: [{ text: 'JOURNAL_PRIVATE' }] }, summary: { text: 'SUMMARY_PRIVATE', upTo: 1 },
      files: [{ id: 'file1', name: 'data.csv', content: 'FILE_PRIVATE', size: 12, ts: 1, path: '/PRIVATE/path' }],
      skills: [{ id: 'skill1', name: 'Analyze', desc: 'SKILL_PRIVATE' }] }
  ], shared: { files: [], skills: [] }, hiddenBotIds: [], preferences: { private: 'PREF_PRIVATE' } };
  const calls = [], writes = [], direct = [], handlers = new Map(); let authorized = true;
  for (const channel of OWNER_SETTING_CHANNELS) handlers.set(channel, () => ({ ok: true }));
  handlers.set('config:get', () => ({ profiles: [{ id: 'saved', apiKey: 'KEY_PRIVATE', hasKey: true }], token: 'TOKEN_PRIVATE' }));
  handlers.set('channel:status', () => ({ worker: { connected: true, token: 'CHANNEL_PRIVATE' } }));
  handlers.set('vault:info', () => ({ ok: true, dir: '/PRIVATE/VAULT', files: [{ name: 'one.json', path: '/PRIVATE/file', content: 'SECRET', size: 3, sha256: 'abc' }] }));
  const invoke = async (channel, ...args) => { calls.push({ channel, args: clone(args) }); return handlers.get(channel)(...args); };
  invoke.supports = channel => handlers.has(channel);
  const controller = new AbortController();
  const ctx = { actor: { botId: 'owner', spaceId: null, mode: 'private' }, signal: controller.signal,
    assertAuthorized() { if (!authorized || state.primaryBotId !== 'owner') throw denied(); } };
  const options = { invoke, getState: () => state,
    commitState(next, context) { context.assertAuthorized(); writes.push(clone(next)); state = clone(next); return { ok: true }; },
    config: { view: () => ({ profiles: [{ id: 'saved' }] }) },
    getDesktopDeps: actorId => ({
      createBot: (req, context) => { context.assertAuthorized(); direct.push({ method: 'createBot', req: clone(req), actorId }); return { ok: true, botId: 'created' }; },
      removeBot: (botId, context) => { context.assertAuthorized(); direct.push({ method: 'removeBot', botId, actorId }); return { ok: true }; },
      writeFile: (req, context) => { context.assertAuthorized(); direct.push({ method: 'writeFile', req: clone(req), actorId }); return { ok: true }; },
      readFile: (botId, name, context) => { context.assertAuthorized(); direct.push({ method: 'readFile', botId, name }); return { name, content: 'DISK_PRIVATE' }; },
      bindChannel: (req, context) => { context.assertAuthorized(); direct.push({ method: 'bindChannel', req: clone(req), signal: context.signal }); return { ok: true }; }
    }), ...overrides };
  const action = createOwnerSettingsActions(options);
  return { action, ctx, calls, writes, direct, handlers, options, controller,
    get state() { return state; }, set state(next) { state = next; }, revoke() { authorized = false; } };
}

test('finite intents map exact connection and node arguments to existing UI handlers', async () => {
  const f = fixture();
  await f.action('connections.upsert', { id: 'new', name: 'Model', baseUrl: 'https://api.example/v1', apiKey: 'key', model: 'm' }, f.ctx);
  await f.action('connections.select', { profileId: 'saved' }, f.ctx);
  await f.action('connections.models', { profileId: 'saved' }, f.ctx);
  await f.action('connections.summary-model', { model: 'summary' }, f.ctx);
  await f.action('node.configure', { url: 'https://node.example', token: 'node', device: 'Mac' }, f.ctx);
  assert.deepEqual(f.calls, [
    { channel: 'config:profile-upsert', args: [{ id: 'new', name: 'Model', baseUrl: 'https://api.example/v1', apiKey: 'key', model: 'm' }] },
    { channel: 'config:profile-select', args: ['saved'] }, { channel: 'llm:test', args: [{ profileId: 'saved' }] },
    { channel: 'config:set', args: [{ summaryModel: 'summary' }] },
    { channel: 'node:set', args: [{ url: 'https://node.example', token: 'node', device: 'Mac' }] }
  ]);
  await assert.rejects(f.action('connections.select', { profileId: 'absent' }, f.ctx), { code: 'SETTINGS_NOT_FOUND' });
  await assert.rejects(f.action('connections.upsert', { id: 'x', baseUrl: 'https://user:key@api.example?key=x' }, f.ctx), { code: 'SETTINGS_INVALID' });
});

test('context-aware invocation binds only the trusted host context and enables late commit guards', async () => {
  const f = fixture(), wait = deferred(); let captured, effects = 0;
  f.options.invoke.withContext = async (ctx, channel, ...args) => {
    captured = { ctx, channel, args }; await wait.promise;
    ctx.assertAuthorized(); effects++; return { ok: true };
  };
  const pending = f.action('channels.bind', { botId: 'worker', token: 'secret' }, f.ctx);
  assert.equal(captured.ctx, f.ctx); assert.equal(captured.channel, 'channel:bind');
  assert.deepEqual(captured.args, [{ botId: 'worker', token: 'secret' }]);
  f.revoke(); wait.resolve();
  await assert.rejects(pending, { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(effects, 0); assert.equal(f.direct.length, 0); assert.equal(f.calls.length, 0);
});

test('no raw channel names, inherited intent names, injected actor, accessors or arbitrary state fields', async () => {
  const f = fixture();
  for (const intent of ['config:set', 'shell:run', 'constructor', 'toString', '__proto__']) {
    assert.equal(f.action.supports(intent), false);
    await assert.rejects(f.action(intent, {}, f.ctx), { code: 'SETTINGS_INVALID' });
  }
  for (const extra of ['actor', 'callerRole', 'leader', 'primary', 'channel', 'path', 'state']) {
    await assert.rejects(f.action('connections.list', { [extra]: 'owner' }, f.ctx), { code: 'SETTINGS_INVALID' });
  }
  let read = false; const accessor = {};
  Object.defineProperty(accessor, 'id', { enumerable: true, get() { read = true; return 'x'; } });
  await assert.rejects(f.action('connections.upsert', accessor, f.ctx), { code: 'SETTINGS_INVALID' });
  assert.equal(read, false); assert.equal(f.calls.length, 0); assert.equal(f.writes.length, 0);
});

test('missing handlers and unimplemented lifecycle actions are honestly unsupported without mutation', async () => {
  const f = fixture(); f.handlers.delete('node:set');
  assert.equal(f.action.supports('node.configure'), false);
  assert.match(f.action.reason('node.configure'), /宿主/);
  await assert.rejects(f.action('node.configure', { url: '' }, f.ctx), { code: 'SETTINGS_UNAVAILABLE' });
  for (const intent of ['cli.unbind', 'cloud.deploy', 'state.export', 'state.import', 'state.reset']) {
    assert.equal(f.action.supports(intent), false); assert.ok(f.action.reason(intent));
    await assert.rejects(f.action(intent, {}, f.ctx), { code: 'SETTINGS_UNAVAILABLE' });
  }
  assert.equal(f.calls.length, 0); assert.equal(f.writes.length, 0);
});

test('every supported intent has a static inspectable plain argument schema without authority fields', () => {
  const f = fixture();
  for (const intent of f.action.supportedActions) {
    const schema = f.action.describe(intent);
    assert.ok(schema, intent); assert.equal(Object.getPrototypeOf(schema), Object.prototype);
    assert.equal(schema.type, 'object'); assert.equal(schema.additionalProperties, false);
    assert.ok(Array.isArray(schema.required));
    for (const [key, property] of Object.entries(schema.properties)) {
      assert.ok(property.description, intent + '.' + key);
      assert.ok(!['actor', 'callerRole', 'leader', 'primary', 'channel', 'path'].includes(key), key);
    }
    schema.properties.injected = { type: 'string' };
    assert.equal(f.action.describe(intent).properties.injected, undefined);
  }
  assert.equal(f.action.describe('constructor'), null); assert.equal(f.action.describe('shell:run'), null);
  assert.deepEqual(f.action.describe('channels.bind').required, ['botId', 'token']);
});

test('trusted guard and cancellation run before every owner effect', async () => {
  const f = fixture();
  await assert.rejects(f.action('connections.list', {}, {}), { code: 'SETTINGS_HOST_INVALID' });
  f.revoke();
  await assert.rejects(f.action('skills.add', { botId: 'worker', name: 'Injected' }, f.ctx), { code: 'SETTINGS_SCOPE_DENIED' });
  const g = fixture(); g.controller.abort();
  await assert.rejects(g.action('node.configure', { url: '' }, g.ctx), { code: 'ABORTED' });
  assert.equal(f.writes.length, 0); assert.equal(g.calls.length, 0);
});

test('read responses recheck authority after await and do not return late private data', async () => {
  const f = fixture(), wait = deferred();
  f.handlers.set('config:get', () => wait.promise);
  const running = f.action('connections.list', {}, f.ctx);
  f.revoke(); wait.resolve({ apiKey: 'PRIVATE', profiles: [] });
  await assert.rejects(running, { code: 'SETTINGS_SCOPE_DENIED' });
});

test('committed writes report revoked access without misleading retryable failure or data', async () => {
  const f = fixture(), wait = deferred();
  f.handlers.set('node:set', () => wait.promise);
  const running = f.action('node.configure', { url: '' }, f.ctx);
  f.revoke(); wait.resolve({ ok: true, token: 'PRIVATE' });
  assert.deepEqual(await running, { ok: true, committed: true, accessRevoked: true, readbackRequired: true });
  assert.equal(f.calls.length, 1);
});

test('list projections redact credentials, private paths, file contents, memory and skill definitions', async () => {
  const f = fixture();
  const results = await Promise.all([
    f.action('connections.list', {}, f.ctx), f.action('files.list', { botId: 'worker' }, f.ctx),
    f.action('skills.list', { botId: 'worker' }, f.ctx), f.action('channels.status', { botId: 'worker' }, f.ctx),
    f.action('vault.status', {}, f.ctx)
  ]);
  assert.deepEqual(results[0], { profiles: [{ id: 'saved', hasKey: true }] });
  assert.deepEqual(results[1], { ok: true, botId: 'worker', files: [{ id: 'file1', name: 'data.csv', size: 12, ts: 1 }] });
  assert.deepEqual(results[2], { ok: true, botId: 'worker', skills: [{ id: 'skill1', name: 'Analyze', hasDefinition: true }] });
  assert.deepEqual(results[3], { connected: true });
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE|SECRET|\/PRIVATE/);
});

test('unknown Bots and filesystem paths cannot reach handlers or desktop deps', async () => {
  const f = fixture();
  for (const [intent, args] of [
    ['cli.configure', { botId: 'absent', model: 'x' }], ['bot.remove', { botId: 'absent' }],
    ['primary.change', { botId: 'absent' }], ['files.list', { botId: 'absent' }],
    ['channels.bind', { botId: 'absent', token: 'x' }], ['memory.clear', { botId: 'absent', kind: 'summary' }]
  ]) await assert.rejects(f.action(intent, args, f.ctx), { code: 'SETTINGS_NOT_FOUND' });
  for (const name of ['../secret', '/tmp/secret', 'a\\b', '.', 'a\0b']) {
    await assert.rejects(f.action('files.import', { botId: 'worker', name, content: 'x' }, f.ctx), { code: 'SETTINGS_INVALID' });
    await assert.rejects(f.action('vault.sync', { direction: 'pull', name }, f.ctx), { code: 'SETTINGS_INVALID' });
  }
  assert.equal(f.calls.length, 0); assert.equal(f.direct.length, 0); assert.equal(f.writes.length, 0);
});

test('direct Bot and file operations use bound primary deps, never model authority or host paths', async () => {
  const f = fixture();
  await f.action('bot.create', { name: 'Research', persona: 'Analyze', toolsEnabled: false }, f.ctx);
  await f.action('bot.remove', { botId: 'worker' }, f.ctx);
  await f.action('files.import', { botId: 'worker', name: 'new.csv', content: 'a,b' }, f.ctx);
  assert.deepEqual(f.direct, [
    { method: 'createBot', req: { name: 'Research', persona: 'Analyze', toolsEnabled: false }, actorId: 'owner' },
    { method: 'removeBot', botId: 'worker', actorId: 'owner' },
    { method: 'writeFile', req: { botId: 'worker', name: 'new.csv', content: 'a,b' }, actorId: 'owner' }
  ]);
  assert.equal(f.calls.length, 0);
});

test('CLI, channel and primary mappings retain exact UI request shape', async () => {
  const f = fixture();
  await f.action('cli.configure', { botId: 'worker', model: null, reasoningEffort: 'high', specialties: ['SQL'] }, f.ctx);
  await f.action('cli.bind', { botId: 'worker' }, f.ctx);
  await f.action('channels.access', { botId: 'worker', allowedChatIds: ['123'] }, f.ctx);
  await f.action('channels.unbind', { botId: 'worker' }, f.ctx);
  await f.action('primary.change', { botId: 'worker' }, f.ctx);
  assert.deepEqual(f.calls, [
    { channel: 'agents:workspace-configure', args: [{ botId: 'worker', model: null, reasoningEffort: 'high', specialties: ['SQL'] }] },
    { channel: 'agents:workspace-onboard', args: [{ botId: 'worker' }] },
    { channel: 'channel:set-access', args: [{ botId: 'worker', allowedChatIds: ['123'] }] },
    { channel: 'channel:unbind', args: ['worker'] }, { channel: 'primary:set', args: ['worker'] }
  ]);
  await f.action('channels.bind', { botId: 'worker', token: 'secret' }, f.ctx);
  assert.equal(f.direct.at(-1).method, 'bindChannel'); assert.equal(f.direct.at(-1).signal, f.ctx.signal);
});

test('strict state changes preserve other Bots, private state, permission flags and lifecycle bindings', async () => {
  const f = fixture(), before = clone(f.state);
  await f.action('skills.update', { botId: 'worker', id: 'skill1', name: 'Better' }, f.ctx);
  await f.action('bot.hide', { botId: 'worker' }, f.ctx);
  await f.action('memory.clear', { botId: 'worker', kind: 'summary' }, f.ctx);
  const expected = clone(before); expected.bots[1].skills[0].name = 'Better'; expected.bots[1].settingsRevision = 1; expected.hiddenBotIds = ['worker']; expected.bots[1].summary = { text: '', upTo: 0, invalidated: true };
  assert.deepEqual(f.state, expected);
  await f.action('bot.restore', { botId: 'worker' }, f.ctx); assert.deepEqual(f.state.hiddenBotIds, []);
  await assert.rejects(f.action('bot.hide', { botId: 'owner' }, f.ctx), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.action('skills.update', { botId: 'worker', id: 'skill1', toolsEnabled: true }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('memory.clear', { botId: 'worker', kind: 'all' }, f.ctx), { code: 'SETTINGS_INVALID' });
});

test('Agent skill buttons advance class revision so queued renderer saves cannot undo the edit', async () => {
  const f = fixture(), queued = clone(f.state);
  await f.action('skills.add', { botId: 'worker', id: 'newskill', name: 'SQL' }, f.ctx);
  assert.equal(f.state.bots[1].settingsRevision, 1);
  assert.deepEqual(f.state.bots[1].skills[0], { id: 'newskill', name: 'SQL', desc: '' });
  const protectedState = protectRendererBotSettings(queued, f.state);
  assert.equal(protectedState.stale, true);
  assert.deepEqual(protectedState.state.bots[1].skills, f.state.bots[1].skills);
  await f.action('skills.remove', { botId: 'worker', id: 'newskill' }, f.ctx);
  assert.equal(f.state.bots[1].settingsRevision, 2);
});

test('file/skill shares are metadata-only unless caller explicitly requests the definition', async () => {
  const f = fixture();
  assert.equal((await f.action('files.share', { botId: 'worker', id: 'file1' }, f.ctx)).contentIncluded, false);
  assert.equal((await f.action('skills.share', { botId: 'worker', id: 'skill1' }, f.ctx)).definitionIncluded, false);
  assert.doesNotMatch(JSON.stringify(f.state.shared), /PRIVATE/);
  await f.action('files.share', { botId: 'worker', id: 'file1', includeContent: true }, f.ctx);
  await f.action('skills.share', { botId: 'worker', id: 'skill1', includeDefinition: true }, f.ctx);
  assert.equal(f.state.shared.files[0].content, 'FILE_PRIVATE'); assert.equal(f.state.shared.skills[0].desc, 'SKILL_PRIVATE');
  const before = clone(f.state.bots[1]); await f.action('files.remove', { botId: 'worker', id: 'file1' }, f.ctx);
  before.files = []; assert.deepEqual(f.state.bots[1], before);
});

test('summarization derives messages from trusted state and does not commit if role or conversation changes while awaiting', async () => {
  const f = fixture(), wait = deferred(); f.handlers.set('llm:summarize', () => wait.promise);
  const pending = f.action('memory.summarize', { botId: 'worker', count: 1 }, f.ctx);
  assert.deepEqual(f.calls[0], { channel: 'llm:summarize', args: [{ botId: 'worker', messages: [{ role: 'user', text: 'CHAT_PRIVATE' }] }] });
  f.state.bots[1].messages.push({ role: 'assistant', text: 'New' }); wait.resolve({ ok: true, text: 'Summary' });
  await assert.rejects(pending, { code: 'SETTINGS_STALE' }); assert.equal(f.writes.length, 0);
  const g = fixture(), wait2 = deferred(); g.handlers.set('llm:summarize', () => wait2.promise);
  const revoked = g.action('memory.summarize', { botId: 'worker', count: 1 }, g.ctx);
  g.revoke(); wait2.resolve({ ok: true, text: 'Private summary' });
  await assert.rejects(revoked, { code: 'SETTINGS_SCOPE_DENIED' }); assert.equal(g.writes.length, 0);
});

test('summarization commits only the selected prefix and explicit memory clears retain unrelated data', async () => {
  const f = fixture(); f.handlers.set('llm:summarize', () => ({ ok: true, text: 'Safe summary' }));
  await f.action('memory.summarize', { botId: 'worker', count: 1 }, f.ctx);
  assert.deepEqual(f.state.bots[1].summary, { text: 'Safe summary', upTo: 1, memoryRevision: 0 });
  await f.action('memory.clear', { botId: 'worker', kind: 'profile' }, f.ctx);
  assert.equal(f.state.bots[1].memory.profile, '');
  assert.deepEqual(f.state.bots[1].memory.journal, [{ text: 'JOURNAL_PRIVATE' }]);
  assert.equal(f.state.bots[1].memory._personal.state.records.some(record => record.deleted), true);
  assert.equal(f.state.bots[1].summary.text, '');
  assert.equal(f.state.bots[1].messages[0].text, 'CHAT_PRIVATE');
});

test('a summary generated before a memory correction is not committed afterward', async () => {
  const f = fixture(), wait = deferred(); f.handlers.set('llm:summarize', () => wait.promise);
  const pending = f.action('memory.summarize', { botId: 'worker', count: 1 }, f.ctx);
  f.state.bots[1].memory = require('../src/personal-memory').clearPersonalMemory(f.state.bots[1].memory, 'worker', 'profile');
  wait.resolve({ ok: true, text: 'Old preference' });
  await assert.rejects(pending, { code: 'SETTINGS_STALE' });
  assert.equal(f.writes.length, 0);
});

test('meta import accepts inert JSON or native picker, not local paths or executable object hooks', async () => {
  const f = fixture();
  await f.action('meta.import', {}, f.ctx); await f.action('meta.import', { json: { format: 1, bots: [] } }, f.ctx);
  assert.deepEqual(f.calls, [{ channel: 'meta-profile:import', args: [{}] }, { channel: 'meta-profile:import', args: [{ json: { format: 1, bots: [] } }] }]);
  await assert.rejects(f.action('meta.import', { path: '/private.json' }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('meta.import', { json: { toJSON: () => ({}) } }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('cloud.prepare', { inspectionId: 'i', copyModels: true, botIds: ['absent'] }, f.ctx), { code: 'SETTINGS_NOT_FOUND' });
  await f.action('cloud.prepare', { inspectionId: 'i', copyModels: true, botIds: ['worker'] }, f.ctx);
  assert.deepEqual(f.calls.at(-1), { channel: 'cloud:prepare', args: [{ inspectionId: 'i', copyModels: true, botIds: ['worker'] }] });
});

test('fallback getters are bounded first-party services and channel set has no model IPC escape', async () => {
  const invoke = async () => assert.fail('missing handler invoked'); invoke.supports = () => false;
  const f = fixture({ invoke, getAgentWorkspace: () => ({ snapshot: () => ({ agents: [{ id: 'codex', auth: 'PRIVATE', executable: '/PRIVATE/bin' }] }) }),
    getCompanion: () => ({ status: () => ({ enabled: true }), setEnabled: enabled => ({ ok: true, enabled }) }) });
  assert.equal(f.action.supports('cli.list'), true); assert.equal(f.action.supports('companion.status'), true);
  assert.deepEqual(await f.action('cli.list', {}, f.ctx), { agents: [{ id: 'codex' }] });
  assert.deepEqual(await f.action('companion.set-enabled', { enabled: false }, f.ctx), { ok: true, enabled: false });
  assert.throws(() => OWNER_SETTING_CHANNELS.add('shell:run'), /read-only/);
  assert.equal(OWNER_SETTING_CHANNELS.has('shell:run'), false); assert.equal(OWNER_SETTING_CHANNELS.has('state:save'), false);
});

test('Magpie intents use the same finite UI handlers; no arbitrary bundle path or remote gateway', async () => {
  const f = fixture();
  for (const action of ['status','install','enable','sync','disable']) await f.action('magpie.'+action, {}, f.ctx);
  await f.action('magpie.configure', {gatewayUrl:'http://127.0.0.1:3425',apiKey:'PRIVATE'}, f.ctx);
  await f.action('magpie.use-model', {modelId:'subscription/model'}, f.ctx);
  assert.deepEqual(f.calls.map(c=>c.channel), ['magpie:status','magpie:install',
    'magpie:enable','magpie:status','magpie:sync','magpie:status','magpie:disable','magpie:status',
    'magpie:configure','magpie:status','magpie:useModel','magpie:status']);
  assert.deepEqual(f.calls[1].args,[{kind:'bundled'}]);
  for (const args of [{sourcePath:'/tmp/code'},{kind:'directory'},{url:'https://example.test/plugin'}])
    await assert.rejects(f.action('magpie.install',args,f.ctx),{code:'SETTINGS_INVALID'});
  for (const gatewayUrl of ['https://example.test','http://127.0.0.1:3425/v1','http://user:key@localhost:3425','http://localhost:3425?key=x'])
    await assert.rejects(f.action('magpie.configure',{gatewayUrl},f.ctx),{code:'SETTINGS_INVALID'});
  assert.equal(f.action.describe('magpie.configure').additionalProperties,false);
  f.revoke(); await assert.rejects(f.action('magpie.enable',{},f.ctx),{code:'SETTINGS_SCOPE_DENIED'});
});

test('connections.upsert syncToMagpie & magpie.provider-upsert validate endpoints and fail closed', async () => {
  const f = fixture();
  await f.action('connections.upsert', {
    id: 'qwen-vip', name: 'Qwen VIP', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    apiKey: 'sk-secret-value', syncToMagpie: true
  }, f.ctx);
  assert.deepEqual(f.calls.at(-1), {
    channel: 'magpie:provider-upsert',
    args: [{
      id: 'qwen-vip', name: 'Qwen VIP', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      apiKey: 'sk-secret-value', syncToMagpie: true
    }]
  });

  await f.action('connections.upsert', {
    id: 'studio-only', baseUrl: 'https://api.example/v1', apiKey: 'sk-studio-only', syncToMagpie: false
  }, f.ctx);
  assert.deepEqual(f.calls.at(-1), {
    channel: 'config:profile-upsert',
    args: [{ id: 'studio-only', baseUrl: 'https://api.example/v1', apiKey: 'sk-studio-only' }]
  });

  await assert.rejects(f.action('connections.upsert', { id: 'bad', clearKey: true, syncToMagpie: true }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('connections.upsert', { id: 'bad-ws', baseUrl: 'https://api.example/v1', apiKey: '   ', syncToMagpie: true }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('magpie.provider-upsert', { id: 'bad-ctrl', name: 'A\nB', baseUrl: 'https://api.example/v1', apiKey: 'sk' }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('magpie.provider-upsert', { id: 'bad-kctrl', baseUrl: 'https://api.example/v1', apiKey: 'sk\r\n' }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('magpie.provider-upsert', { id: '__proto__', baseUrl: 'https://api.example/v1', apiKey: 'sk' }, f.ctx), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.action('magpie.provider-upsert', { id: 'x', baseUrl: 'https://user:pass@api.example/v1?k=1', apiKey: 'sk' }, f.ctx), { code: 'SETTINGS_INVALID' });

  f.handlers.delete('magpie:provider-upsert');
  await assert.rejects(f.action('connections.upsert', { id: 'x', baseUrl: 'https://api.example/v1', apiKey: 'sk', syncToMagpie: true }, f.ctx), { code: 'SETTINGS_UNAVAILABLE' });
});
