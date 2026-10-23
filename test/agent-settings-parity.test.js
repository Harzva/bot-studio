'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Appearance } = require('../src/appearance');
const { Config } = require('../src/config');
const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');
const { createAgentSettingsService } = require('../src/agent-settings-service');
const { createOwnerSettingsActions, OWNER_SETTING_CHANNELS } = require('../src/agent-settings-owner-actions');
const { SETTINGS_CATALOG } = require('../src/agent-settings-catalog');
const { SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { createDshHost } = require('../src/dsh-host');
const { FeishuManager } = require('../src/feishu-manager');
const { BotServiceManager } = require('../src/bot-service-manager');
const { MagpieManager } = require('../src/magpie-manager');
const { createMagpieHost } = require('../vendor/dsh-magpie-openbot');
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-settings-parity-'));
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain' }, { id: 'worker' }] };
  const context = createSettingsCommitContext(), controller = new AbortController();
  const ctx = { actor: { botId: 'brain', spaceId: null, mode: 'private' }, signal: controller.signal,
    assertAuthorized() { if (state.primaryBotId !== 'brain') throw Object.assign(Error('changed'), { code: 'SETTINGS_SCOPE_DENIED' }); } };
  const appearance = context.protect(new Appearance(home, { themeSource: 'system', shouldUseDarkColors: false }, { systemLocale: 'zh-CN' }), ['save']);
  const handlers = new Map([
    ['appearance:get', () => appearance.view()], ['appearance:set', theme => appearance.set(theme)],
    ['appearance:set-language', language => appearance.setLanguage(language)]
  ]), calls = [], approvals = [];
  const invoke = async (channel, ...args) => { calls.push({ channel, args }); return handlers.get(channel)(...args); };
  invoke.supports = channel => handlers.has(channel);
  invoke.withContext = (ctx, channel, ...args) => context.run(ctx, () => invoke(channel, ...args));
  const ownerAction = createOwnerSettingsActions({ invoke, getState: () => state });
  const service = createAgentSettingsService({ getState: () => state, ownerAction, approve: async detail => { approvals.push(detail); return true; } });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, state, context, controller, ctx, appearance, handlers, calls, approvals, ownerAction, service,
    owner: service.depsFor(ctx.actor) };
}

test('Chinese discovery finds the executable language schema and keeps host gaps visible', async t => {
  const f = fixture(t);
  const result = await f.owner.settingsDescribe({ query: '语言' });
  const entry = result.items.find(item => item.id === 'appearance.language');
  assert.equal(entry.status, 'allowed'); assert.equal(entry.operation, 'write');
  assert.deepEqual(entry.argsSchema.properties.language.enum, ['system', 'zh-CN', 'en']);
  assert.equal(entry.readbackAction, 'appearance.read');
  const unavailable = await f.owner.settingsDescribe({ actionId: 'executors.switch' });
  assert.equal(unavailable.items[0].status, 'unsupported');
  assert.match(unavailable.items[0].reason, /回读/);
  assert.equal((await f.owner.settingsDescribe({ actionId: 'state.reset' })).items[0].status, 'unsupported');
  await assert.rejects(f.owner.settingsDescribe({ query: {} }), { code: 'SETTINGS_INVALID' });
});

test('ordinary appearance settings persist without a permission prompt and read back restart semantics', async t => {
  const f = fixture(t);
  const theme = await f.owner.settingsAction({ actionId: 'appearance.theme', args: { theme: 'dark' } });
  assert.equal(theme.committed, true); assert.equal(theme.readback.theme, 'dark');
  const lang = await f.owner.settingsAction({ actionId: 'appearance.language', args: { language: 'en' } });
  assert.equal(lang.readback.language, 'en'); assert.equal(lang.readback.activeLanguage, 'zh-CN');
  assert.equal(lang.readback.requiresRestart, true); assert.equal(f.approvals.length, 0);
  const restarted = new Appearance(f.home, { themeSource: 'system' }, { systemLocale: 'zh-CN' });
  assert.equal(restarted.view().theme, 'dark'); assert.equal(restarted.view().activeLanguage, 'en');
  assert.equal(restarted.view().requiresRestart, false);
});

test('worker and forged authority cannot change global settings; primary replacement stops a delayed save', async t => {
  const f = fixture(t);
  const worker = f.service.depsFor({ botId: 'worker', spaceId: null, mode: 'private' });
  await assert.rejects(worker.settingsAction({ actionId: 'appearance.theme', args: { theme: 'dark' } }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.owner.settingsAction({ actionId: 'appearance.theme', args: { theme: 'dark', actor: 'brain' } }), { code: 'SETTINGS_INVALID' });
  assert.equal(f.calls.length, 0);
  const wait = deferred();
  f.handlers.set('appearance:set', async value => { await wait.promise; return f.appearance.set(value); });
  const pending = f.owner.settingsAction({ actionId: 'appearance.theme', args: { theme: 'dark' } });
  // Let the asynchronous service admission reach the delayed handler.
  await new Promise(resolve => setImmediate(resolve));
  f.state.primaryBotId = 'worker'; wait.resolve();
  await assert.rejects(pending, { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(f.appearance.view().theme, 'system'); assert.equal(fs.existsSync(f.appearance.file), false);
});

test('a committed write with failed readback reports a receipt, not an invitation to repeat the write', async t => {
  const f = fixture(t);
  f.handlers.set('appearance:get', () => { throw Error('view unavailable'); });
  const result = await f.ownerAction('appearance.theme', { theme: 'dark' }, f.ctx);
  assert.equal(result.committed, true); assert.equal(result.readbackRequired, true);
  assert.equal(result.readbackAction, 'appearance.read');
  assert.equal(JSON.parse(fs.readFileSync(f.appearance.file)).theme, 'dark');
  assert.equal(f.calls.filter(call => call.channel === 'appearance:set').length, 1);
});

test('executor switching routes version and idempotency key unchanged and verifies the resulting binding', async t => {
  const f = fixture(t), request = { botId: 'worker', expectedRevision: 4, executorId: 'pi', requestId: 'switch-1', model: 'chosen' };
  f.handlers.set('executors:switch', args => { assert.deepEqual(args, request); return { ok: true }; });
  f.handlers.set('executors:inspect', botId => ({ ok: true, botId, binding: { executorId: 'pi', revision: 5, model: 'chosen' } }));
  const result = await f.owner.settingsAction({ actionId: 'executors.switch', args: request });
  assert.equal(f.approvals.length, 1); assert.equal(result.readback.binding.revision, 5);
  assert.deepEqual(f.calls.map(row => row.channel), ['executors:switch', 'executors:inspect']);
  for (const args of [{ ...request, expectedRevision: -1 }, { ...request, channel: 'state:save' }, { ...request, botId: 'absent' }]) {
    await assert.rejects(f.ownerAction('executors.switch', args, f.ctx));
  }
  assert.equal(f.calls.length, 2);
});

test('new catalog rejects accessors, sparse lists, prototype keys, paths and unrecognized settings before invoking a handler', async t => {
  const f = fixture(t);
  for (const entry of SETTINGS_CATALOG) f.handlers.set(entry.channel, () => ({ ok: true }));
  let getter = false;
  const accessor = {}; Object.defineProperty(accessor, 'theme', { get() { getter = true; return 'dark'; } });
  await assert.rejects(f.ownerAction('appearance.theme', accessor, f.ctx), { code: 'SETTINGS_INVALID' });
  assert.equal(getter, false);
  for (const args of [
    { name: 'FS', appId: 'cli_1234567890abcdef', botId: 'worker', allowedUsers: new Array(2) },
    { name: 'FS', appId: 'cli_1234567890abcdef', botId: 'worker', allowedUsers: ['u', 'u'] },
    { name: 'FS', appId: 'cli_1234567890abcdef', botId: 'worker', allowedUsers: ['u'], path: '/private' }
  ]) await assert.rejects(f.ownerAction('feishu.save', args, f.ctx), { code: 'SETTINGS_INVALID' });
  for (const id of ['shell:run', 'constructor', 'toString']) await assert.rejects(f.ownerAction(id, {}, f.ctx), { code: 'SETTINGS_INVALID' });
  assert.equal(f.calls.length, 0);
  for (const entry of SETTINGS_CATALOG) assert(OWNER_SETTING_CHANNELS.has(entry.channel));
});

test('Feishu saves through its real store, redacts secrets and blocks commits after asynchronous drain loses authority', async t => {
  const f = fixture(t), config = new Config(f.home);
  config.upsertProfile({ id: 'fixture', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'fixture', model: 'fixture' });
  f.state.bots.forEach(bot => { bot.providerId = 'fixture'; });
  const manager = new FeishuManager({ home: f.home, config, getState: () => f.state, beforeMutation: f.context.assertCurrent });
  t.after(() => manager.close());
  f.handlers.set('feishu:status', () => manager.status());
  f.handlers.set('feishu:save', input => manager.save(input));
  const input = { name: 'Support', appId: 'cli_1234567890abcdef', appSecret: 'PRIVATE_CREDENTIAL', botId: 'worker', allowedUsers: ['ou_alice'] };
  const saved = await f.owner.settingsAction({ actionId: 'feishu.save', args: input });
  assert.equal(saved.committed, true); assert.equal(saved.readback.connections[0].name, 'Support');
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_CREDENTIAL/);
  const id = saved.readback.connections[0].id, before = fs.readFileSync(manager.file, 'utf8'), wait = deferred();
  manager.stopConnection = async () => { await wait.promise; };
  const pending = f.ownerAction('feishu.save', { ...input, id, name: 'Rejected' }, f.ctx);
  await new Promise(resolve => setImmediate(resolve)); f.state.primaryBotId = 'worker'; wait.resolve();
  await assert.rejects(pending, { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(fs.readFileSync(manager.file, 'utf8'), before);
});

for (const existing of [false, true]) test('queued API/MCP and Magpie configuration cannot commit after cancellation (existing=' + existing + ')', async t => {
  const f = fixture(t), config = new Config(f.home);
  const managers = [new BotServiceManager({ home: f.home, config, getState: () => f.state, beforeMutation: f.context.assertCurrent }),
    new MagpieManager({ home: f.home, config, assertOpen: f.context.assertCurrent })];
  t.after(() => Promise.all(managers.map(manager => manager.close())));
  if (existing) {
    await managers[0].configure({ port: 4917 });
    await managers[1].configure({ gatewayUrl: 'http://127.0.0.1:3424', apiKey: 'SAVED_KEY' });
  }
  const before = managers.map(manager => ({ data: structuredClone(manager.data),
    bytes: fs.existsSync(manager.file) ? fs.readFileSync(manager.file) : null }));
  const wait = deferred(); managers.forEach(manager => { manager.queue = wait.promise; });
  const pending = [f.context.run(f.ctx, () => managers[0].configure({ port: 4918 })),
    f.context.run(f.ctx, () => managers[1].configure({ gatewayUrl: 'http://127.0.0.1:3426' }))];
  f.controller.abort(); wait.resolve();
  for (const result of await Promise.allSettled(pending)) { assert.equal(result.status, 'rejected'); assert.equal(result.reason.code, 'ABORTED'); }
  managers.forEach((manager, index) => {
    assert.deepEqual(manager.data, before[index].data);
    if (existing) assert.deepEqual(fs.readFileSync(manager.file), before[index].bytes);
    else assert.equal(fs.existsSync(manager.file), false);
  });
});

test('public Magpie host propagates queued cancellation through owner settings without committing', async t => {
  const f = fixture(t), config = new Config(f.home);
  const seed = new MagpieManager({ home: f.home, config });
  await seed.configure({ gatewayUrl: 'http://127.0.0.1:3424', apiKey: 'SAVED_KEY' });
  const before = fs.readFileSync(seed.file); await seed.close();
  let checks = 0;
  const host = createMagpieHost({ home: f.home, config, assertOpen() {
    // invoke() checks once synchronously; ready() checks again when its queued
    // operation starts. This uses the production host's public contract.
    if (++checks === 2) f.controller.abort();
    f.context.assertCurrent();
  } });
  t.after(() => host.close());
  f.handlers.set('magpie:configure', input => host.invoke('configure', input));
  f.handlers.set('magpie:status', () => host.invoke('status'));
  await assert.rejects(f.ownerAction('magpie.configure', { gatewayUrl: 'http://127.0.0.1:3426' }, f.ctx),
    { code: 'ABORTED', message: '设置操作已取消。' });
  assert.equal(checks, 2);
  assert.deepEqual(fs.readFileSync(seed.file), before);
  const restarted = new MagpieManager({ home: f.home, config });
  t.after(() => restarted.close());
  assert.equal(restarted.status().status.gatewayUrl, 'http://127.0.0.1:3424');
  assert.equal(restarted.status().status.hasKey, true);
});

test('API/MCP port, Magpie gateway and supervision use their real stores and approved authority', async t => {
  const f = fixture(t), config = new Config(f.home);
  const api = new BotServiceManager({ home: f.home, config, getState: () => f.state, beforeMutation: f.context.assertCurrent });
  const magpie = new MagpieManager({ home: f.home, config, assertOpen: f.context.assertCurrent });
  const { createSupervisionAuthority } = require('../src/supervision-authority');
  const authority = createSupervisionAuthority({ getState: () => f.state, commitState: next => {
    f.context.assertCurrent(); Object.assign(f.state, next); return { ok: true };
  } });
  t.after(() => Promise.all([api.close(), magpie.close()]));
  f.handlers.set('bot-service:configure', input => api.configure(input));
  f.handlers.set('bot-service:status', () => api.status());
  f.handlers.set('magpie:configure', input => magpie.configure(input));
  f.handlers.set('magpie:status', () => magpie.refresh());
  f.handlers.set('supervision-permission:set', input => ({ ok: true, data: authority.set(input) }));
  f.handlers.set('supervision-permission:get', input => ({ ok: true, data: authority.get(input) }));
  const port = await f.owner.settingsAction({ actionId: 'bot-service.configure', args: { port: 4918 } });
  assert.equal(port.readback.port, 4918); assert.equal(JSON.parse(fs.readFileSync(api.file)).port, 4918);
  const gateway = await f.owner.settingsAction({ actionId: 'magpie.configure', args: { gatewayUrl: 'http://127.0.0.1:3426', apiKey: 'PRIVATE_KEY' } });
  assert.equal(gateway.readback.status.gatewayUrl, 'http://127.0.0.1:3426');
  assert.equal(JSON.parse(fs.readFileSync(magpie.file)).gatewayUrl, 'http://127.0.0.1:3426');
  assert.doesNotMatch(JSON.stringify(gateway), /PRIVATE_KEY/);
  const permission = await f.owner.settingsAction({ actionId: 'supervision.update', args: { botId: 'worker', expectedRevision: 0, enabled: true } });
  assert.equal(permission.readback.data.enabled, true); assert.equal(permission.readback.data.revision, 1);
  assert.equal(f.state.bots[1].supervisionEnabled, true);
  assert.equal(f.approvals.length, 3);
});

for (const engine of ['dsh', 'pi', 'legacy']) test(engine + ': real model tool loop discovers, changes and reads actual persisted appearance', { timeout: 60000 }, async t => {
  const f = fixture(t), runtime = createDshHost({ rootDir: path.join(f.home, 'dsh') });
  const actions = [
    ['settings_describe', { query: 'language' }],
    ['settings_action', { actionId: 'appearance.language', args: { language: 'en' } }],
    ['settings_action', { actionId: 'appearance.read' }]
  ];
  let steps = 0, last;
  const result = await runtime.runAgentTools({ botId: 'brain', context: { botId: 'brain', runId: 'appearance-loop' },
    messages: [{ role: 'user', content: '把界面语言改成英文并检查是否生效。' }], allowedTools: [...SETTINGS_TOOL_NAMES],
    maxSteps: 6, deps: f.owner, callModel: async request => {
      last = request;
      if (steps === actions.length) return { message: { content: 'English saved; normal restart required.' } };
      const [name, args] = actions[steps++];
      return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'settings-' + steps, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } };
    } }, engine);
  assert.equal(result.stop, 'done'); assert(result.calls.every(call => call.ok));
  const readback = JSON.parse(last.messages.filter(message => message.role === 'tool').at(-1).content).data;
  assert.equal(readback.language, 'en'); assert.equal(readback.requiresRestart, true);
  assert.equal(JSON.parse(fs.readFileSync(f.appearance.file)).language, 'en'); assert.equal(f.approvals.length, 0);
});
