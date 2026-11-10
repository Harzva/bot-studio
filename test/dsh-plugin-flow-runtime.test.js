'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { createDshHost } = require('../src/dsh-host');

const runtimeUrl = pathToFileURL(require.resolve('@openbot/bot-agent-runtime'));
const runtime = import(runtimeUrl.href);
const botId = 'bot_a';
const timeout = 60000;

function tool(name, args, id) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function setup(t, { collision = false, toolSchemas } = {}) {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-dsh-flow-')));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const { BotProfileStore } = await runtime;
  const modulePath = fileURLToPath(new URL('../examples/identity-plugin.js', runtimeUrl));
  const catalog = [{ id: 'identity', version: '0.1.0', modulePath, ...(toolSchemas ? { toolSchemas } : {}), capabilities: [
    { id: 'bot.identity', title: 'BOT 身份能力', tools: [collision ? 'files_write' : 'bot_identity'] }
  ] }];
  const store = new BotProfileStore({ rootDir, pluginCatalog: catalog });
  await store.configure({ botId: 'bot_b', plugins: [] });
  let pending = false, admissions = 0, activations = 0, activeCatalog = [];
  const runLock = path.join(rootDir, botId, 'run.lock');
  const enabled = [{ id: 'identity', config: { label: 'A 的身份' } }];
  const host = createDshHost({ rootDir, getPluginCatalog: () => activeCatalog });
  const options = {
    botId, messages: [{ role: 'user', content: '完成原任务。' }],
    allowedTools: ['settings_plugins', 'files_write'], dshTimeoutMs: 20000,
    dshPluginFlow: {
      hasPendingActivation: () => pending,
      async activate({ profileRevision, signal }) {
        activations++;
        signal.throwIfAborted();
        assert.equal(pending, true);
        await assert.rejects(fs.lstat(runLock), { code: 'ENOENT' });
        assert.equal((await store.get(botId)).revision, profileRevision);
        const profile = await store.configure({ botId, plugins: enabled });
        activeCatalog = catalog;
        pending = false;
        return { catalog, profileRevision: profile.revision, allowedTools: profile.allowedTools };
      }
    },
    deps: {
      async settingsPlugins({ action }) {
        assert.equal(action, 'install');
        admissions++;
        await fs.lstat(runLock);
        // The active DSH process owns this profile until the epoch settles.
        await assert.rejects(store.configure({ botId, plugins: enabled }), { code: 'PROFILE_BUSY' });
        pending = true;
        return { admitted: true, enabled: false, activationPending: true };
      }
    }
  };
  return { host, options, store, runLock, counts: () => ({ admissions, activations }) };
}

test('real DSH reloads the approved tool in the same provider transcript and executes original effects once', { timeout }, async t => {
  const { host, options, store, runLock, counts } = await setup(t);
  const approvals = [], events = [];
  let modelCalls = 0, writes = 0;
  const result = await host.runAgentTools({
    ...options, maxSteps: 4,
    deps: { ...options.deps, writeFile: async args => { writes++; return { name: args.name }; } },
    approve: async request => { approvals.push(request.name); return true; },
    onEvent: event => events.push(event),
    async callModel({ messages, tools }) {
      const names = tools.map(entry => entry.function.name);
      switch (++modelCalls) {
        case 1:
          assert.equal(names.includes('bot_identity'), false);
          return { message: { content: '', reasoning_content: 'provider-only', tool_calls: [
            tool('settings_plugins', { action: 'install' }, 'install-id'),
            tool('files_write', { botId, name: 'original.txt', content: 'original' }, 'write-id')
          ] }, usage: { total_tokens: 2 } };
        case 2:
          assert.equal(names.includes('bot_identity'), true);
          assert.equal(names.includes('files_write'), true);
          assert.equal(messages.filter(row => row.role === 'user').length, 1);
          assert.equal(messages.find(row => row.reasoning_content)?.reasoning_content, 'provider-only');
          assert.deepEqual(messages.filter(row => row.role === 'tool').map(row => row.tool_call_id), ['install-id', 'write-id']);
          assert.match(messages.find(row => row.tool_call_id === 'install-id').content, /activationPending/);
          assert.equal(messages.some(row => String(row.content).includes('OpenBot 插件装配交接。')), false);
          return { tool_calls: [tool('bot_identity', {}, 'plugin-id')], usage: { total_tokens: 3 } };
        case 3:
          assert.match(messages.find(row => row.tool_call_id === 'plugin-id').content, /A 的身份/);
          return { content: '原任务完成。', usage: { total_tokens: 5 } };
        default:
          assert.fail('provider call replay');
      }
    }
  }, 'dsh');
  assert.deepEqual(counts(), { admissions: 1, activations: 1 });
  assert.equal(writes, 1);
  assert.deepEqual(approvals, ['files_write', 'bot_identity']);
  assert.deepEqual(result.calls.map(row => row.id), ['install-id', 'write-id', 'plugin-id']);
  assert.equal(result.stop, 'done');
  assert.equal(result.steps, 3);
  assert.equal(result.usage.total_tokens, 10);
  assert.equal(result.dsh.modelCalls, 3);
  assert.equal(result.dsh.schedulerModelCalls, 4);
  assert.equal(result.dsh.sessionIds.length, 2);
  assert.notEqual(...result.dsh.sessionIds);
  assert.equal(result.dsh.pluginCalls, 1);
  assert.equal(events.filter(row => row.type === 'final').length, 1);
  assert.equal((await store.get('bot_b')).plugins.length, 0);
  await assert.rejects(fs.lstat(runLock), { code: 'ENOENT' });
});

test('an exhausted provider budget does not activate or open a second DSH epoch', { timeout }, async t => {
  const { host, options, store, counts } = await setup(t);
  let modelCalls = 0;
  const result = await host.runAgentTools({ ...options, maxSteps: 1, async callModel() {
    modelCalls++;
    return { tool_calls: [tool('settings_plugins', { action: 'install' }, 'install-id')] };
  } }, 'dsh');
  assert.equal(result.stop, 'max-steps');
  assert.equal(modelCalls, 1);
  assert.equal(result.dsh.sessionIds.length, 1);
  assert.deepEqual(counts(), { admissions: 1, activations: 0 });
  assert.equal((await store.get(botId)).plugins.length, 0);
});

test('cancellation after staging blocks both activation and another model request', { timeout }, async t => {
  const { host, options, store, counts } = await setup(t);
  const controller = new AbortController();
  let modelCalls = 0;
  await assert.rejects(host.runAgentTools({
    ...options, signal: controller.signal,
    onEvent: event => { if (event.type === 'result' && event.name === 'settings_plugins') controller.abort(); },
    async callModel() {
      modelCalls++;
      return { tool_calls: [tool('settings_plugins', { action: 'install' }, 'install-id')] };
    }
  }, 'dsh'), { code: 'ABORTED' });
  assert.equal(modelCalls, 1);
  assert.deepEqual(counts(), { admissions: 1, activations: 0 });
  assert.equal((await store.get(botId)).plugins.length, 0);
});

test('an activated plugin cannot replace a built-in host tool', { timeout }, async t => {
  const { host, options, counts } = await setup(t, { collision: true });
  let modelCalls = 0;
  await assert.rejects(host.runAgentTools({ ...options, async callModel() {
    modelCalls++;
    return { tool_calls: [tool('settings_plugins', { action: 'install' }, 'install-id')] };
  } }, 'dsh'), { code: 'DSH_PLUGIN_FLOW_INVALID' });
  assert.equal(modelCalls, 1);
  assert.deepEqual(counts(), { admissions: 1, activations: 1 });
});

test('an inspected tool cannot change its schema on activation or on a later run', { timeout }, async t => {
  const { host, options, store, runLock, counts } = await setup(t, { toolSchemas: [{ name: 'bot_identity',
    description: 'Read the identity and workspace of the current BOT.',
    parameters: { type: 'object', properties: { approvedOnly: { type: 'integer' } }, required: ['approvedOnly'] } }] });
  let modelCalls = 0, writes = 0;
  await assert.rejects(host.runAgentTools({ ...options, approve: async () => true,
    deps: { ...options.deps, writeFile: async () => { writes++; return { ok: true }; } },
    async callModel() {
      modelCalls++;
      return { tool_calls: [tool('settings_plugins', { action: 'install' }, 'install-once'),
        tool('files_write', { botId, name: 'original.txt', content: 'before plugin activation' }, 'write-once')] };
    },
  }, 'dsh'), error => error.code === 'DSH_PLUGIN_SCHEMA_CHANGED' && /绑定已写入，本轮未确认加载/.test(error.message));
  assert.deepEqual(counts(), { admissions: 1, activations: 1 });
  assert.equal(modelCalls, 1);
  assert.equal(writes, 1);
  await assert.rejects(fs.lstat(runLock), { code: 'ENOENT' });
  assert.equal((await store.get(botId)).plugins.length, 1);
  const next = { botId, messages: options.messages, async callModel() { modelCalls++; return { content: '后续任务。' }; } };
  await assert.rejects(host.runAgentTools(next, 'dsh'), { code: 'DSH_PLUGIN_SCHEMA_CHANGED' });
  assert.equal(modelCalls, 1);
  await store.configure({ botId, plugins: [] });
  assert.equal((await host.runAgentTools(next, 'dsh')).text, '后续任务。');
  assert.equal(modelCalls, 2);
  assert.equal(writes, 1);
});

test('bundle plugin execution cleans up ephemeral profile symlinks so unified profile inventory succeeds across runs', { timeout }, async t => {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-dsh-bundle-inv-')));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const { BotProfileStore, fingerprintBundle } = await runtime;
  const bundleDir = path.join(rootDir, 'bundles', 'pace-fixture');
  await fs.mkdir(bundleDir, { recursive: true, mode: 0o700 });
  const packageName = 'openbot-pace-fixture', version = '1.0.0';
  await fs.writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
    name: packageName, version, type: 'module', main: './index.js',
    exports: { '.': './index.js', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } }
  }));
  await fs.writeFile(path.join(bundleDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'pace-fixture', name: packageName }] }]));
  await fs.writeFile(path.join(bundleDir, 'index.js'), `
export const name = 'pace-fixture';
export const inject = ['tools'];
export async function apply(ctx) {
  ctx.tools.register({
    name: 'pace_fixture_calc',
    description: 'Fixture pace tool',
    parameters: { type: 'object', properties: { km: { type: 'number' } }, required: ['km'] },
    output: { schema: { type: 'string' }, render: (_a, x) => [{ type: 'text', text: String(x) }] },
    async execute(args) { return 'km=' + args.km; }
  });
}
`);
  const fp = fingerprintBundle(bundleDir, { version });
  const catalog = [{
    id: 'pace-fixture', kind: 'bundle', version, packageName, bundlePath: fp.bundlePath, sha256: fp.sha256,
    capabilities: [{ id: 'pace.tools', title: 'Pace fixture', tools: ['pace_fixture_calc'] }]
  }];
  const dshRoot = path.join(rootDir, 'dsh');
  const store = new BotProfileStore({ rootDir: dshRoot, pluginCatalog: catalog });
  await store.configure({ botId, plugins: [{ id: 'pace-fixture', enabled: true }], capabilityIds: ['pace.tools'] });
  const host = createDshHost({ rootDir: dshRoot, getPluginCatalog: () => catalog });
  const { businessInventory } = require('../src/unified-workspace-profile');
  for (let epoch = 0; epoch < 2; epoch++) {
    let step = 0;
    const res = await host.runAgentTools({
      botId, messages: [{ role: 'user', content: 'run pace fixture' }],
      allowedTools: ['pace_fixture_calc'], maxSteps: 2, approve: async () => true,
      async callModel({ messages, tools }) {
        if (++step === 1) {
          assert(tools.some(row => row.function.name === 'pace_fixture_calc'));
          return { tool_calls: [tool('pace_fixture_calc', { km: 5 + epoch }, 'call-' + epoch)] };
        }
        assert.match(messages.find(row => row.role === 'tool').content, new RegExp('km=' + (5 + epoch)));
        return { content: 'done-' + epoch };
      }
    }, 'dsh');
    assert.equal(res.stop, 'done');
    assert.equal(res.dsh.pluginCalls, 1);
    const inv = businessInventory(rootDir);
    assert(inv.includePaths.includes('dsh'));
  }
});
