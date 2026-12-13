'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  BUILTIN_PROFILE_IDS,
  createGenericPluginHost,
  createGenericPluginHostRegistry,
  createLegacyCompatibleHosts,
  computerManifest,
  validateExport,
} = require('../src/desktop-plugin-generic-host');
const { validateManifest } = require('../src/desktop-plugin-contract');
const { botbarView } = require('../src/botbar-state');

const REPO_ROOT = path.resolve(__dirname, '..');
const DELETED_BESPOKE_HOSTS = [
  'src/desktop-plugin-algorithm-host.js',
  'src/desktop-plugin-botbar-host.js',
  'src/desktop-plugin-capture-host.js',
  'src/desktop-plugin-computer-host.js',
  'src/desktop-plugin-n8n-host.js',
];

function makeTempDir(t, prefix = 'openbot-generic-host-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBotbarNativeOptions(dir) {
  const windows = [];
  const handles = new Map();
  class MockWindow extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = options;
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = {};
      this.webContents.send = () => {};
      this.webContents.setWindowOpenHandler = () => {};
      windows.push(this);
    }
    isDestroyed() { return !!this.dead; }
    loadFile() {}
    showInactive() {}
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = b; }
    destroy() { this.dead = true; this.emit('closed'); }
  }
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [{ id: 1, workArea: { x: 0, y: 20, width: 1200, height: 800 } }];
  const state = { bots: [{ id: 'bot-1', name: 'Alpha' }, { id: 'bot-2', name: 'Beta' }] };
  return {
    windows,
    nativeOptions: {
      BrowserWindow: MockWindow,
      ipcMain: { handle: (name, fn) => handles.set(name, fn), removeHandler: name => handles.delete(name) },
      screen,
      root: REPO_ROOT,
      dir,
      getView: () => botbarView(state),
      openMain() {},
    },
  };
}

const mockSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value.split('').reverse().join('')),
  decryptString: value => value.toString().split('').reverse().join(''),
};

test('all 5 bespoke desktop-plugin-*-host.js files are deleted and replaced by generic host', () => {
  for (const rel of DELETED_BESPOKE_HOSTS) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `${rel} must be deleted`);
  }
  const hostFiles = fs.readdirSync(path.join(REPO_ROOT, 'src'))
    .filter(name => /^desktop-plugin-.+-host\.js$/.test(name))
    .sort();
  assert.deepEqual(hostFiles, ['desktop-plugin-generic-host.js']);
  assert.deepEqual(BUILTIN_PROFILE_IDS, ['algorithm', 'botbar', 'capture', 'computer', 'n8n']);
  assert.equal(typeof validateExport, 'function');
  assert.equal(typeof computerManifest, 'function');
});

test('algorithm profile instantiates, executes actions, handles errors, and disposes via generic host', async t => {
  const home = makeTempDir(t, 'openbot-generic-algo-');
  const binding = { pluginId: 'algorithm-lab', epoch: 1, releaseDigest: 'a'.repeat(64) };
  const host = createGenericPluginHost('algorithm', {
    home,
    getService: () => ({ binding: () => binding }),
    resolveBot: id => id === 'bot-1',
  });
  t.after(() => host.dispose());

  assert.equal(host.pluginId, 'algorithm-lab');
  assert.equal(host.profileId, 'algorithm');
  assert.equal(host.state, 'idle');

  await host.start();
  assert.equal(host.state, 'running');
  assert.equal(host.status().available, true);
  assert.equal(host.health().ok, true);

  const dag = await host.invoke('analyze-dag', {
    steps: [{ taskId: 'a', dependsOn: [] }, { taskId: 'b', dependsOn: ['a'] }],
  });
  assert.equal(dag.valid, true);
  assert.deepEqual(dag.topologicalOrder, ['a', 'b']);

  await assert.rejects(host.invoke('nonexistent-op', {}), { code: 'DESKTOP_PLUGIN_ALGORITHM_SCOPE' });

  await host.dispose();
  assert.equal(host.state, 'disposed');
  assert.equal(host.health().ok, false);
  await assert.rejects(host.invoke('status', {}), { code: 'GENERIC_PLUGIN_HOST_DISPOSED' });

  const unconfigured = createGenericPluginHost('algorithm', {});
  assert.equal(unconfigured.status().available, false);
  assert.equal(unconfigured.health().ok, false);
  await unconfigured.dispose();
});

test('botbar profile instantiates, shows/configures/hides, handles errors, and disposes cleanly', async t => {
  const uiDir = makeTempDir(t, 'openbot-generic-botbar-');
  const { windows, nativeOptions } = makeBotbarNativeOptions(uiDir);
  const binding = { pluginId: 'botbar', epoch: 1, releaseDigest: 'b'.repeat(64) };
  const host = createGenericPluginHost('botbar', {
    getService: () => ({ binding: () => binding }),
    resolveBot: id => id === 'bot-1',
    nativeOptions,
  });
  t.after(() => host.dispose());

  await host.start();
  assert.equal(host.health().ok, true);
  const shown = await host.invoke('show', {});
  assert.equal(shown.visible, true);
  assert.equal(shown.botCount, 2);
  assert.equal(windows.length, 1);

  const configured = await host.invoke('configure', { name: 'Studio Bar', motion: false });
  assert.equal(configured.name, 'Studio Bar');
  assert.equal(configured.motion, false);

  const hidden = await host.invoke('hide', {});
  assert.equal(hidden.visible, false);

  await assert.rejects(host.invoke('bad-op', {}), { code: 'DESKTOP_PLUGIN_BOTBAR_SCOPE' });
  await host.dispose();
  assert.equal(host.state, 'disposed');
});

test('capture profile executes contract-checked operations, rejects invalid scope, and disposes', async t => {
  const targetId = 'c'.repeat(32);
  const appEntry = { targetId, name: 'Notes', windowTitle: 'Notes' };
  const binding = { pluginId: 'desktop-capture', epoch: 2, releaseDigest: 'd'.repeat(64), record: {} };
  let closedCount = 0;
  let host;
  const service = {
    binding: () => binding,
    async invoke(_plugin, method, input, ctx) {
      const brokerEntry = host.broker[method];
      const brokerInput = method === 'capture.applications' ? {} : input;
      return brokerEntry.invoke(brokerInput, {
        pluginId: 'desktop-capture',
        contributionId: method,
        epoch: binding.epoch,
        releaseDigest: binding.releaseDigest,
        scope: ctx.scope,
        assertCurrent: () => ctx.guard(),
        own: () => {},
      });
    },
  };
  const mockNative = {
    busy: false,
    capture: {
      status: () => ({ supported: true }),
      listApplications: async () => ({ ok: true, applications: [appEntry] }),
      capture: async () => ({ image: 'img-ref', metadata: { targetName: 'Notes' } }),
    },
    recording: { active: false, blocked: false, status: () => ({ supported: true }) },
    captureSelf: async () => ({ image: 'self-img' }),
    close: async () => { closedCount += 1; },
  };

  host = createGenericPluginHost('capture', {
    getService: () => service,
    resolveBot: id => id === 'bot-1',
    createNative: () => mockNative,
  });
  t.after(() => host.dispose());

  await host.start();
  assert.equal(host.status().enabled, true);
  assert.equal(host.health().ok, true);

  const listed = await host.invoke('applications', {}, { botId: 'bot-1', guard: () => {} });
  assert.deepEqual(listed.applications, [appEntry]);

  const shot = await host.invoke('screenshot', { source: 'application', targetId }, { botId: 'bot-1', guard: () => {} });
  assert.equal(shot.image, 'img-ref');

  await assert.rejects(
    host.invoke('applications', {}, { botId: 'unauthorized-bot', guard: () => {} }),
    { code: 'DESKTOP_PLUGIN_CAPTURE_SCOPE' }
  );

  await host.dispose();
  assert.equal(closedCount, 1);
  assert.equal(host.state, 'disposed');
});

test('computer profile reports status/health, supports generic & legacy invoke, and validates manifest', async t => {
  const helperSha = 'e'.repeat(64);
  const manifest = computerManifest('1.0.0', [{ id: 'computer', path: 'bin/dsh-cua-native', sha256: helperSha }]);
  validateManifest(manifest);

  const binding = {
    pluginId: 'mac-computer',
    epoch: 3,
    releaseDigest: 'f'.repeat(64),
    record: { release: { manifest } },
  };
  let closed = false;
  const host = createGenericPluginHost('computer', {
    getService: () => ({ binding: () => binding }),
    resolveBot: id => id === 'bot-1',
    nativeOptions: { platform: 'darwin' },
    createDriver: () => ({
      busy: false,
      status: () => ({ supported: true, driver: 'dsh-macos', permissions: { accessibility: true, screenRecording: true }, sessionLocked: false, checkedAt: 123, busy: false }),
      closeTurn: async () => {},
      close: async () => { closed = true; },
    }),
  });
  t.after(() => host.dispose());

  await host.start();
  const s = host.status();
  assert.equal(s.pluginId, 'mac-computer');
  assert.equal(s.profileId, 'computer');
  assert.equal(s.enabled, true);
  assert.equal(s.epoch, 3);
  assert.equal(host.health().ok, true);

  const viaGeneric = await host.invoke('status');
  assert.equal(viaGeneric.enabled, true);
  const viaLegacyObj = await host.invoke({ operation: 'status' }, { botId: 'bot-1', runId: 'r1', guard: () => {} });
  assert.equal(viaLegacyObj.enabled, true);

  await assert.rejects(
    host.invoke({ operation: 'list' }, { botId: 'unknown', runId: 'r1', guard: () => {} }),
    { code: 'DESKTOP_PLUGIN_COMPUTER_SCOPE' }
  );

  await host.dispose();
  assert.equal(host.state, 'disposed');
  assert.equal(closed, false); // driver is lazily instantiated only on native execution
});

test('n8n profile connects, lists workflows, guards invalid input, and disposes via generic host', async t => {
  const dir = makeTempDir(t, 'openbot-generic-n8n-');
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/workflows')) {
      return Response.json({ data: [{ id: 'wf-1', name: 'Daily Digest', active: true }] });
    }
    if (u.pathname.endsWith('/executions')) {
      return Response.json({ data: [{ id: '1', workflowId: 'wf-1', status: 'success' }] });
    }
    return new Response(null, { status: 404 });
  };
  const host = createGenericPluginHost('n8n', {
    directory: dir,
    safeStorage: mockSafeStorage,
    fetchImpl,
  });
  t.after(() => host.dispose());

  await host.start();
  assert.equal(host.status().configured, true);
  assert.equal(host.health().ok, true);

  const empty = await host.invoke('status', {});
  assert.deepEqual(empty, { instances: [] });

  await assert.rejects(
    host.invoke('connect', { label: 'Bad', url: 'http://remote.invalid', apiKey: 'secret' }),
    { code: 'N8N_INPUT' }
  );

  const { instance } = await host.invoke('connect', { label: 'Local', url: 'http://localhost:5678', apiKey: 'secret' });
  assert.equal(instance.label, 'Local');

  const listed = await host.invoke('list', { instanceId: instance.id });
  assert.equal(listed.workflows.length, 1);
  assert.equal(listed.workflows[0].id, 'wf-1');

  await host.dispose();
  assert.equal(host.state, 'disposed');
});

test('registry manages all 5 built-in profiles plus custom manifest-driven host without bespoke files', async t => {
  const baseDir = makeTempDir(t, 'openbot-generic-reg-');
  const bindingFor = id => ({ pluginId: id, epoch: 1, releaseDigest: '1'.repeat(64), record: {} });
  const getService = () => ({ binding: id => bindingFor(id) });
  const resolveBot = id => id === 'bot-1';

  const legacy = createLegacyCompatibleHosts({
    getService,
    resolveBot,
    home: path.join(baseDir, 'algo'),
    n8n: { directory: path.join(baseDir, 'n8n'), safeStorage: mockSafeStorage },
  });
  t.after(() => legacy.disposeAll());

  assert.equal(legacy.registry.has('algorithm-lab'), true);
  assert.equal(legacy.registry.has('algorithm'), true);
  assert.equal(legacy.registry.has('botbar'), true);
  assert.equal(legacy.registry.has('desktop-capture'), true);
  assert.equal(legacy.registry.has('mac-computer'), true);
  assert.equal(legacy.registry.has('n8n-workflows'), true);
  assert.equal(legacy.registry.list().length, 5);
  assert.equal(legacy.registry.getStatus('algorithm').pluginId, 'algorithm-lab');

  // Register a brand-new custom manifest-driven plugin host without adding any bespoke host file.
  let disposedCustom = false;
  const customManifest = {
    schema: 'openbot.desktop-plugin/1',
    id: 'weather-beacon',
    name: 'Weather Beacon',
    version: '1.0.0',
    hostApi: '^1.1.0',
    platforms: ['darwin', 'linux', 'win32'],
    architectures: ['arm64', 'x64'],
    minimumOS: {},
    runtime: { kind: 'node-process', node: '>=22 <26', nativeAddons: false },
    entry: 'worker.cjs',
    dataVersion: 1,
    capabilities: ['weather.read'],
    contributions: {
      tools: [{
        id: 'weather.forecast',
        title: 'Forecast',
        method: 'forecast',
        input: {
          type: 'object',
          properties: { city: { type: 'string', minLength: 1, maxLength: 64 } },
          required: ['city'],
          additionalProperties: false,
        },
        capabilities: ['weather.read'],
      }],
      actions: [],
      settings: [],
      panels: [],
    },
    nativeHelpers: [],
  };

  const registry = createGenericPluginHostRegistry();
  const custom = registry.register({
    manifest: customManifest,
    handlers: {
      forecast: async ({ city }) => ({ city, condition: 'clear', celsius: 24 }),
    },
    onDispose: () => { disposedCustom = true; },
  });

  await registry.startAll();
  assert.equal(registry.get('weather-beacon'), custom);
  assert.equal(registry.getHealth('weather-beacon').ok, true);

  const forecast = await registry.invoke('weather-beacon', 'forecast', { city: 'Shenzhen' });
  assert.deepEqual(forecast, { city: 'Shenzhen', condition: 'clear', celsius: 24 });

  const viaBroker = await custom.broker['weather.forecast'].invoke(
    { city: 'Tokyo' },
    { pluginId: 'weather-beacon', assertCurrent() {} }
  );
  assert.deepEqual(viaBroker, { city: 'Tokyo', condition: 'clear', celsius: 24 });

  // Schema validation rejects unknown fields or missing required fields
  await assert.rejects(
    registry.invoke('weather-beacon', 'forecast', { city: 'Shenzhen', extra: 1 }),
    { code: 'DESKTOP_PLUGIN_INVALID' }
  );
  await assert.rejects(
    registry.invoke('weather-beacon', 'unknownMethod', {}),
    { code: 'GENERIC_PLUGIN_HOST_METHOD_NOT_FOUND' }
  );
  assert.throws(() => registry.getStatus('no-such-plugin'), { code: 'GENERIC_PLUGIN_HOST_NOT_FOUND' });
  assert.throws(() => createGenericPluginHost('no-such-profile'), { code: 'GENERIC_PLUGIN_HOST_UNKNOWN_PROFILE' });

  await registry.stopAll();
  assert.equal(custom.state, 'stopped');
  await registry.disposeAll();
  assert.equal(disposedCustom, true);
  assert.equal(custom.state, 'disposed');
  assert.equal(registry.list().length, 0);
});
