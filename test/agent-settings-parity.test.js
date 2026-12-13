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
const { createHarnessMagpieBridge } = require('../src/harness-magpie-bridge');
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
    ['appearance:set-language', language => appearance.setLanguage(language)],
    ['appearance:set-chat-typography', value => appearance.setChatTypography(value)]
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

test('chat typography discovery exposes both languages, exact accepted values and current readback', async t => {
  const f = fixture(t);
  for (const query of ['字体', '字号', 'font', 'size', 'typography']) {
    const result = await f.owner.settingsDescribe({ query });
    const entry = result.items.find(item => item.id === 'appearance.chat-typography');
    assert.equal(entry.status, 'allowed'); assert.equal(entry.operation, 'write');
    assert.equal(entry.readbackAction, 'appearance.read');
    assert.equal(entry.argsSchema.additionalProperties, false);
    assert.deepEqual(entry.argsSchema.required, ['chatFont', 'chatFontSize']);
    assert.deepEqual(entry.argsSchema.properties.chatFont.enum, ['system', 'pingfang', 'serif', 'mono']);
    assert.deepEqual(entry.argsSchema.properties.chatFontSize.enum, [13, 14, 15, 16, 18, 20]);
  }
  const current = await f.owner.settingsAction({ actionId: 'appearance.read' });
  assert.equal(current.chatFont, 'system'); assert.equal(current.chatFontSize, 14);
});

test('every advertised chat typography pair persists through the shared store and reopen without approval', async t => {
  const f = fixture(t);
  await f.owner.settingsAction({ actionId: 'appearance.theme', args: { theme: 'dark' } });
  await f.owner.settingsAction({ actionId: 'appearance.language', args: { language: 'en' } });
  for (const chatFont of ['system', 'pingfang', 'serif', 'mono']) {
    for (const chatFontSize of [13, 14, 15, 16, 18, 20]) {
      const args = { chatFont, chatFontSize };
      const result = await f.owner.settingsAction({ actionId: 'appearance.chat-typography', args });
      assert.equal(result.committed, true); assert.equal(result.readbackAction, 'appearance.read');
      assert.equal(result.readback.chatFont, chatFont); assert.equal(result.readback.chatFontSize, chatFontSize);
      assert.deepEqual(JSON.parse(fs.readFileSync(f.appearance.file)), { schema: 1, theme: 'dark', language: 'en', ...args, sidebarAvatarSize: 'medium' });
      const reopened = new Appearance(f.home, { themeSource: 'system' }, { systemLocale: 'zh-CN' }).view();
      assert.equal(reopened.chatFont, chatFont); assert.equal(reopened.chatFontSize, chatFontSize);
      assert.equal(reopened.theme, 'dark'); assert.equal(reopened.activeLanguage, 'en');
    }
  }
  assert.equal(f.approvals.length, 0);
  assert.deepEqual(f.calls.at(-2), { channel: 'appearance:set-chat-typography', args: [{ chatFont: 'mono', chatFontSize: 20 }] });
  assert.equal(f.calls.at(-1).channel, 'appearance:get');
  await f.owner.settingsAction({ actionId: 'appearance.theme', args: { theme: 'light' } });
  await f.owner.settingsAction({ actionId: 'appearance.language', args: { language: 'system' } });
  const reopened = new Appearance(f.home, { themeSource: 'system' }).view();
  assert.equal(reopened.chatFont, 'mono'); assert.equal(reopened.chatFontSize, 20);
});

test('typography rejects unknown fields, unsupported CSS/fonts/sizes and incomplete pairs before IPC', async t => {
  const f = fixture(t);
  const invalid = [{}, { chatFont: 'serif' }, { chatFontSize: 18 },
    { chatFont: 'serif', chatFontSize: 18, actor: 'brain' }, { chatFont: 'serif', chatFontSize: 18, channel: 'state:save' }];
  for (const chatFont of ['Arial', 'Serif', '', 'url(https://example.com)', null, 1]) invalid.push({ chatFont, chatFontSize: 18 });
  for (const chatFontSize of [12, 17, 19, 21, 14.5, '14', null, NaN, Infinity]) invalid.push({ chatFont: 'serif', chatFontSize });
  let getter = false;
  const accessor = { chatFontSize: 18 };
  Object.defineProperty(accessor, 'chatFont', { get() { getter = true; return 'serif'; } });
  invalid.push(accessor, JSON.parse('{"chatFont":"serif","chatFontSize":18,"__proto__":{}}'));
  for (const args of invalid) await assert.rejects(f.ownerAction('appearance.chat-typography', args, f.ctx), { code: 'SETTINGS_INVALID' });
  assert.equal(getter, false); assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.appearance.file), false);
});

for (const loss of ['role', 'cancel']) test('typography blocks a delayed commit after ' + loss, async t => {
  const f = fixture(t), args = { chatFont: 'mono', chatFontSize: 18 };
  const worker = f.service.depsFor({ botId: 'worker', spaceId: null, mode: 'private' });
  await assert.rejects(worker.settingsAction({ actionId: 'appearance.chat-typography', args }), { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(f.calls.length, 0);
  // Seed the actual store so a rejected update must preserve existing bytes.
  await f.owner.settingsAction({ actionId: 'appearance.chat-typography', args: { chatFont: 'serif', chatFontSize: 16 } });
  const before = fs.readFileSync(f.appearance.file), wait = deferred();
  f.handlers.set('appearance:set-chat-typography', async value => { await wait.promise; return f.appearance.setChatTypography(value); });
  const pending = f.ownerAction('appearance.chat-typography', args, f.ctx);
  await new Promise(resolve => setImmediate(resolve));
  if (loss === 'role') f.state.primaryBotId = 'worker'; else f.controller.abort();
  wait.resolve();
  await assert.rejects(pending, { code: loss === 'role' ? 'SETTINGS_SCOPE_DENIED' : 'ABORTED' });
  assert.deepEqual(fs.readFileSync(f.appearance.file), before);
  assert.equal(f.appearance.view().chatFont, 'serif'); assert.equal(f.appearance.view().chatFontSize, 16);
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

test('typography requires the shared readback host and reports a receipt if readback fails after commit', async t => {
  const f = fixture(t), args = { chatFont: 'pingfang', chatFontSize: 15 };
  f.handlers.delete('appearance:get');
  const unavailable = await f.owner.settingsDescribe({ actionId: 'appearance.chat-typography' });
  assert.equal(unavailable.items[0].status, 'unsupported');
  await assert.rejects(f.ownerAction('appearance.chat-typography', args, f.ctx), { code: 'SETTINGS_UNAVAILABLE' });
  assert.equal(f.calls.length, 0);
  f.handlers.set('appearance:get', () => { throw Error('view unavailable'); });
  const result = await f.ownerAction('appearance.chat-typography', args, f.ctx);
  assert.equal(result.committed, true); assert.equal(result.readbackRequired, true);
  assert.equal(result.readbackAction, 'appearance.read');
  assert.equal(f.calls.filter(call => call.channel === 'appearance:set-chat-typography').length, 1);
  const reopened = new Appearance(f.home, { themeSource: 'system' }).view();
  assert.equal(reopened.chatFont, 'pingfang'); assert.equal(reopened.chatFontSize, 15);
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
    ['settings_describe', { query: '字体' }],
    ['settings_action', { actionId: 'appearance.chat-typography', args: { chatFont: 'serif', chatFontSize: 18 } }],
    ['settings_action', { actionId: 'appearance.read' }]
  ];
  let steps = 0, last;
  const result = await runtime.runAgentTools({ botId: 'brain', context: { botId: 'brain', runId: 'appearance-loop' },
    messages: [{ role: 'user', content: '把界面语言改成英文，聊天字体改成衬线18号并检查保存。' }], allowedTools: [...SETTINGS_TOOL_NAMES],
    maxSteps: 8, deps: f.owner, callModel: async request => {
      last = request;
      if (steps === actions.length) return { message: { content: 'English saved; normal restart required.' } };
      const [name, args] = actions[steps++];
      return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'settings-' + steps, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } };
    } }, engine);
  assert.equal(result.stop, 'done'); assert(result.calls.every(call => call.ok));
  const readback = JSON.parse(last.messages.filter(message => message.role === 'tool').at(-1).content).data;
  assert.equal(readback.language, 'en'); assert.equal(readback.requiresRestart, true);
  assert.equal(readback.chatFont, 'serif'); assert.equal(readback.chatFontSize, 18);
  const reopened = new Appearance(f.home, { themeSource: 'system' }).view();
  assert.equal(reopened.chatFont, 'serif'); assert.equal(reopened.chatFontSize, 18);
  assert.equal(JSON.parse(fs.readFileSync(f.appearance.file)).language, 'en'); assert.equal(f.approvals.length, 0);
});

test('Magpie provider router capabilities are discoverable, primary-only, approval-gated, and wire real Config + Bridge end-to-end', async t => {
  const f = fixture(t), config = new Config(f.home), cliHome = path.join(f.home, 'cli-home');
  fs.mkdirSync(cliHome, { recursive: true });
  const magpieProviders = new Map(), cliCalls = [];
  let blockInCli = false;
  const bridge = createHarnessMagpieBridge({
    userDataDir: f.home,
    config,
    assertAuthorized: () => f.context.assertCurrent(),
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_MAGPIE_BIN: '/mock/bin/magpie' },
    execFileImpl: async (_bin, args) => {
      cliCalls.push(args);
      if (args[0] === 'providers') {
        if (blockInCli) f.controller.abort();
        return { stdout: [...magpieProviders.keys()].map(id => `  Provider  ${id}  api.example.com  ● active`).join('\n'), stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'add') {
        const idArg = args.find(a => a.startsWith('id='));
        if (idArg) magpieProviders.set(idArg.slice(3), args);
        return { stdout: 'added', stderr: '' };
      }
      if (args[0] === 'accounts' && args[1] === '--json') return { stdout: '[]', stderr: '' };
      return { stdout: 'ok', stderr: '' };
    }
  });
  f.handlers.set('magpie:hub-summary', () => bridge.getMagpieHubSummary());
  f.handlers.set('magpie:provider-upsert', input => bridge.upsertProviderAndSync(input));
  f.handlers.set('magpie:providers-sync', () => bridge.syncStudioToMagpie());

  for (const query of ['供应商', '路由器', 'Magpie']) {
    const res = await f.owner.settingsDescribe({ query });
    const ids = res.items.map(i => i.id);
    assert(ids.includes('magpie.provider-upsert'), `query=${query} missing magpie.provider-upsert`);
    assert(ids.includes('magpie.providers-sync'), `query=${query} missing magpie.providers-sync`);
    assert(ids.includes('magpie.hub-status'), `query=${query} missing magpie.hub-status`);
  }
  for (const query of ['供应商', '路由器']) {
    const res5 = await f.owner.settingsDescribe({ query, limit: 5 });
    const ids5 = res5.items.map(i => i.id);
    assert(ids5.includes('magpie.provider-upsert'), `limit=5 query=${query} missing magpie.provider-upsert`);
    assert(ids5.includes('magpie.providers-sync'), `limit=5 query=${query} missing magpie.providers-sync`);
    assert(ids5.includes('magpie.hub-status'), `limit=5 query=${query} missing magpie.hub-status`);
  }
  const exact = await f.owner.settingsDescribe({ actionId: 'magpie.provider-upsert' });
  assert.equal(exact.items[0].status, 'requires-user');
  assert.equal(exact.items[0].readbackAction, 'magpie.hub-status');

  const worker = f.service.depsFor({ botId: 'worker', spaceId: null, mode: 'private' });
  await assert.rejects(worker.settingsAction({ actionId: 'magpie.hub-status' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(worker.settingsAction({
    actionId: 'magpie.provider-upsert',
    args: { id: 'qwen-vip', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', apiKey: 'sk-worker-blocked' }
  }), { code: 'SETTINGS_SCOPE_DENIED' });

  const secretKey = 'sk-parity-secret-value-123456';
  const result = await f.owner.settingsAction({
    actionId: 'magpie.provider-upsert',
    args: { id: 'qwen-vip', name: 'Qwen VIP', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', apiKey: secretKey }
  });
  assert.equal(result.committed, true);
  assert.equal(result.magpieSynced, true);
  assert.equal(result.readbackAction, 'magpie.hub-status');
  assert(result.readback.providerIds.includes('qwen-vip'));
  assert.equal(config.view().profiles.some(p => p.id === 'qwen-vip'), true);
  assert.equal(JSON.stringify(result).includes(secretKey), false);
  assert.equal(f.approvals.length, 1);

  // Credential-bearing baseUrl must be stripped from approval detail.arguments BEFORE approval UI & tool-history
  await assert.rejects(f.owner.settingsAction({
    actionId: 'magpie.provider-upsert',
    args: { id: 'poisoned', baseUrl: 'https://user:URL_SECRET@example.test/v1?api_key=QUERY_SECRET', apiKey: 'sk-poisoned-123' }
  }), { code: 'SETTINGS_INVALID' });
  const lastApproval = f.approvals.at(-1);
  assert.doesNotMatch(JSON.stringify(lastApproval), /URL_SECRET|QUERY_SECRET|sk-poisoned-123/);

  const { ToolHistory } = require('../src/tool-history');
  const th = new ToolHistory(f.home);
  th.record({
    type: 'tool', botId: 'brain', name: 'settings_manage',
    args: { actionId: 'magpie.provider-upsert', baseUrl: ' https://user:URL_SECRET@example.test/v1?api_key=QUERY_SECRET', apiKey: 'sk-poisoned-123' }
  });
  assert.doesNotMatch(fs.readFileSync(th.file, 'utf8'), /URL_SECRET|QUERY_SECRET|sk-poisoned-123/);

  // Mid-flight abort stops both Studio config persistence and Magpie CLI mutation
  const callsBeforeAbort = cliCalls.length;
  blockInCli = true;
  await assert.rejects(f.ownerAction('magpie.provider-upsert', {
    id: 'aborted-prov', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-aborted-secret'
  }, f.ctx), { code: 'ABORTED' });
  assert.equal(config.view().profiles.some(p => p.id === 'aborted-prov'), false);
  assert.equal(cliCalls.slice(callsBeforeAbort).some(a => a[0] === 'provider'), false);
});

test('dsh: real model tool loop discovers and upserts provider into Studio + Magpie router via settings_manage', { timeout: 60000 }, async t => {
  const f = fixture(t), config = new Config(f.home), cliHome = path.join(f.home, 'cli-home');
  fs.mkdirSync(cliHome, { recursive: true });
  const magpieProviders = new Map();
  const bridge = createHarnessMagpieBridge({
    userDataDir: f.home,
    config,
    assertAuthorized: () => f.context.assertCurrent(),
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_MAGPIE_BIN: '/mock/bin/magpie' },
    execFileImpl: async (_bin, args) => {
      if (args[0] === 'providers') return { stdout: [...magpieProviders.keys()].map(id => `  Provider  ${id}  api.example.com  ● active`).join('\n'), stderr: '' };
      if (args[0] === 'provider' && args[1] === 'add') {
        const idArg = args.find(a => a.startsWith('id='));
        if (idArg) magpieProviders.set(idArg.slice(3), args);
        return { stdout: 'added', stderr: '' };
      }
      if (args[0] === 'accounts' && args[1] === '--json') return { stdout: '[]', stderr: '' };
      return { stdout: 'ok', stderr: '' };
    }
  });
  f.handlers.set('magpie:hub-summary', () => bridge.getMagpieHubSummary());
  f.handlers.set('magpie:provider-upsert', input => bridge.upsertProviderAndSync(input));
  f.handlers.set('magpie:providers-sync', () => bridge.syncStudioToMagpie());

  const runtime = createDshHost({ rootDir: path.join(f.home, 'dsh') });
  const actions = [
    ['settings_manage', { actionId: 'settings.describe', json: '{"query":"路由器"}' }],
    ['settings_manage', { actionId: 'magpie.provider-upsert', json: JSON.stringify({
      id: 'qwen-vip', name: 'Qwen VIP', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', apiKey: 'sk-loop-secret-654321'
    }) }]
  ];
  let steps = 0;
  const result = await runtime.runAgentTools({
    botId: 'brain',
    context: { botId: 'brain', runId: 'magpie-router-loop' },
    messages: [{ role: 'user', content: '把这个供应商添加到 Bot Studio 并同步到 Magpie 路由器。' }],
    allowedTools: [...SETTINGS_TOOL_NAMES],
    maxSteps: 6,
    deps: f.owner,
    callModel: async () => {
      if (steps === actions.length) return { message: { content: 'Done.' } };
      const [name, args] = actions[steps++];
      return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'm-' + steps, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } };
    }
  }, 'dsh');
  assert.equal(result.stop, 'done');
  assert(result.calls.every(c => c.ok));
  assert.equal(magpieProviders.has('qwen-vip'), true);
  assert.equal(config.view().profiles.some(p => p.id === 'qwen-vip'), true);
  assert.equal(f.approvals.length, 1);
});
