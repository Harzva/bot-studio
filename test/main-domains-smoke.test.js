'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const acorn = require('acorn');
const walk = require('acorn-walk');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAIN_PATH = path.join(REPO_ROOT, 'main.js');
const DOMAINS_DIR = path.join(REPO_ROOT, 'src', 'main-domains');
const MAIN_JS_TARGET_MAX_BYTES = 614400; // Strictly < 600 KB

const EXPECTED_DOMAINS = [
  'desktop-chat-runner.js',
  'ipc-bots-tasks.js',
  'ipc-dsh-and-misc.js',
  'ipc-media-tools.js',
  'ipc-settings-models.js',
  'ipc-workspace.js',
  'local-discovery.js',
  'plugin-hosts.js',
  'profile-vault-ops.js',
  'smart-route.js',
  'task-execution.js',
  'window-lifecycle.js',
  'workspace-service.js',
];

function parseScript(code) {
  return acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    locations: true,
    allowReturnOutsideFunction: true,
  });
}

function collectIpcChannelsFromSource(code) {
  const ast = parseScript(code);
  const channels = new Set();
  const WRAPPERS = new Set(['handle', 'mcpAppHandle', 'uiModelContextHandle', 'viewerHandle', 'cloudHandle']);
  walk.simple(ast, {
    CallExpression(node) {
      if (node.callee.type === 'Identifier' && WRAPPERS.has(node.callee.name)) {
        const a0 = node.arguments[0];
        if (a0 && a0.type === 'Literal' && typeof a0.value === 'string') {
          channels.add(a0.value);
        }
      } else if (
        node.callee.type === 'MemberExpression' &&
        !node.callee.computed &&
        node.callee.object.type === 'Identifier' &&
        node.callee.object.name === 'ipcMain' &&
        (node.callee.property.name === 'handle' || node.callee.property.name === 'on')
      ) {
        const a0 = node.arguments[0];
        if (a0 && a0.type === 'Literal' && typeof a0.value === 'string') {
          channels.add(`ipcMain.${node.callee.property.name}:${a0.value}`);
        }
      }
    },
    ForOfStatement(node) {
      const slice = code.slice(node.right.start, node.right.end);
      for (const m of slice.matchAll(/["']([a-z0-9-]+:[a-z0-9-]+)["']/g)) {
        channels.add(`loop:${m[1]}`);
      }
    },
  });
  return channels;
}

test('main.js is strictly below 600 KB (< 614,400 bytes) and remains readable (unminified)', () => {
  const stat = fs.statSync(MAIN_PATH);
  assert.ok(
    stat.size < MAIN_JS_TARGET_MAX_BYTES,
    `Expected main.js < ${MAIN_JS_TARGET_MAX_BYTES} bytes, got ${stat.size} bytes`
  );
  const src = fs.readFileSync(MAIN_PATH, 'utf8');
  const lines = src.split('\n');
  assert.ok(lines.length > 2000, `Expected readable multi-line main.js, got only ${lines.length} lines`);
  const avgLineLen = stat.size / lines.length;
  assert.ok(avgLineLen < 160, `Average line length ${avgLineLen.toFixed(1)} suggests minification`);
});

test('every src/main-domains/*.js loads cleanly, exports factory/register functions, and has zero circular or broken requires', () => {
  const files = fs.readdirSync(DOMAINS_DIR).filter(f => f.endsWith('.js')).sort();
  for (const expected of EXPECTED_DOMAINS) {
    assert.ok(files.includes(expected), `Missing expected domain module: src/main-domains/${expected}`);
  }

  const mainReal = fs.realpathSync(MAIN_PATH);
  for (const f of files) {
    const fullPath = path.join(DOMAINS_DIR, f);
    const mod = require(fullPath);
    const fnExports = Object.entries(mod).filter(([, v]) => typeof v === 'function');
    assert.ok(fnExports.length >= 1, `src/main-domains/${f} must export at least one factory/register function`);

    const code = fs.readFileSync(fullPath, 'utf8');
    const ast = parseScript(code);
    walk.simple(ast, {
      CallExpression(node) {
        const isReq =
          (node.callee.type === 'Identifier' && node.callee.name === 'require') ||
          (node.callee.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.object.type === 'Identifier' &&
            node.callee.object.name === 'require' &&
            node.callee.property.type === 'Identifier' &&
            node.callee.property.name === 'resolve');
        if (!isReq) return;
        const a0 = node.arguments[0];
        if (!a0 || a0.type !== 'Literal' || typeof a0.value !== 'string') return;
        const spec = a0.value;
        if (!spec.startsWith('.')) return;
        const resolved = require.resolve(spec, { paths: [path.dirname(fullPath)] });
        assert.notEqual(
          fs.realpathSync(resolved),
          mainReal,
          `Circular require to main.js detected in src/main-domains/${f}: require('${spec}')`
        );
      },
    });
  }
});

test('all plugin host, 4-gate bridge, and business adapter wiring is isolated in src/main-domains/plugin-hosts.js', () => {
  const mainSrc = fs.readFileSync(MAIN_PATH, 'utf8');
  assert.equal(
    /desktop-plugin-.*host/.test(mainSrc),
    false,
    'main.js must not directly reference desktop-plugin-*-host or desktop-plugin-host; keep wiring in src/main-domains/plugin-hosts.js'
  );
  const pluginHostsSrc = fs.readFileSync(path.join(DOMAINS_DIR, 'plugin-hosts.js'), 'utf8');
  assert.ok(pluginHostsSrc.includes("require('../desktop-plugin-host')"), 'plugin-hosts.js must own desktop-plugin-host init');
  assert.ok(pluginHostsSrc.includes("require('../desktop-plugin-generic-host')"), 'plugin-hosts.js must wire desktop-plugin-generic-host');
  assert.ok(pluginHostsSrc.includes("require('../desktop-plugin-bridge-gate')"), 'plugin-hosts.js must wire 4-gate desktop-plugin-bridge-gate');
  assert.ok(pluginHostsSrc.includes("require('../plugin-adapters')"), 'plugin-hosts.js must wire built-in business adapters');
  assert.equal(
    /desktop-plugin-(?:algorithm|botbar|capture|computer|n8n)-host/.test(pluginHostsSrc),
    false,
    'plugin-hosts.js must not reference any deleted bespoke plugin host file'
  );
});

test('mainDomainCtx exposes getters for every mainCtx read and setters for every mainCtx write', () => {
  const mainSrc = fs.readFileSync(MAIN_PATH, 'utf8');
  const mainAst = parseScript(mainSrc);
  const ctxDecl = mainAst.body.find(
    s => s.type === 'VariableDeclaration' && s.declarations[0]?.id?.name === 'mainDomainCtx'
  );
  assert.ok(ctxDecl, 'mainDomainCtx declaration missing in main.js');
  const getters = new Set();
  const setters = new Set();
  for (const prop of ctxDecl.declarations[0].init.properties) {
    if (prop.kind === 'get') getters.add(prop.key.name);
    if (prop.kind === 'set') setters.add(prop.key.name);
  }

  const missingGetters = [];
  const missingSetters = [];
  for (const f of fs.readdirSync(DOMAINS_DIR).filter(n => n.endsWith('.js')).sort()) {
    const ast = parseScript(fs.readFileSync(path.join(DOMAINS_DIR, f), 'utf8'));
    walk.ancestor(ast, {
      MemberExpression(node, ancestors) {
        if (
          !node.computed &&
          node.object.type === 'Identifier' &&
          node.object.name === 'mainCtx' &&
          node.property.type === 'Identifier'
        ) {
          const prop = node.property.name;
          const parent = ancestors[ancestors.length - 2];
          const isWrite =
            (parent && parent.type === 'AssignmentExpression' && parent.left === node) ||
            (parent && parent.type === 'UpdateExpression' && parent.argument === node);
          if (isWrite && !setters.has(prop)) missingSetters.push(`${f}: mainCtx.${prop}`);
          if (!isWrite && !getters.has(prop)) missingGetters.push(`${f}: mainCtx.${prop}`);
        }
      },
    });
  }
  assert.deepEqual(missingGetters, [], `Missing mainDomainCtx getters: ${missingGetters.join(', ')}`);
  assert.deepEqual(missingSetters, [], `Missing mainDomainCtx setters: ${missingSetters.join(', ')}`);
});

test('100% of IPC channels from baseline commit 58e1ec2 are preserved across main.js + src/main-domains/*.js', () => {
  const baselineSrc = execFileSync('git', ['show', '58e1ec2:main.js'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const baselineChannels = collectIpcChannelsFromSource(baselineSrc);
  assert.ok(baselineChannels.size >= 400, `Expected >= 400 baseline IPC channels, got ${baselineChannels.size}`);

  const currentChannels = collectIpcChannelsFromSource(fs.readFileSync(MAIN_PATH, 'utf8'));
  for (const f of fs.readdirSync(DOMAINS_DIR).filter(n => n.endsWith('.js'))) {
    for (const ch of collectIpcChannelsFromSource(fs.readFileSync(path.join(DOMAINS_DIR, f), 'utf8'))) {
      currentChannels.add(ch);
    }
  }

  const dropped = [...baselineChannels].filter(ch => !currentChannels.has(ch));
  assert.deepEqual(dropped, [], `Dropped IPC channels compared to 58e1ec2: ${dropped.join(', ')}`);
});

test('smoke-instantiate all domain factories and register all IPC domain modules with mock ipcMain and deps', () => {
  const registeredHandles = new Map();
  const registeredOns = new Map();
  const registeredProtocols = [];

  const mockIpcMain = {
    handle(channel, handler) {
      assert.equal(typeof channel, 'string');
      assert.equal(typeof handler, 'function');
      registeredHandles.set(channel, handler);
    },
    on(channel, handler) {
      assert.equal(typeof channel, 'string');
      assert.equal(typeof handler, 'function');
      registeredOns.set(channel, handler);
    },
  };

  const noop = () => ({});
  const mockCtx = new Proxy(
    {
      __dirname: REPO_ROOT,
      __filename: MAIN_PATH,
      ipcMain: mockIpcMain,
      protocol: { handle(scheme, fn) { registeredProtocols.push(scheme); assert.equal(typeof fn, 'function'); } },
      session: {
        fromPartition: () => ({
          protocol: { handle(scheme, fn) { registeredProtocols.push(`partition:${scheme}`); assert.equal(typeof fn, 'function'); } },
        }),
      },
      fileViewerLib: { VIEW_SCHEME: 'openbot-view' },
      DSH_HUB_SCHEME: 'openbot-dsh-hub',
      DESKTOP_PLUGIN_ASSET_SCHEME: 'openbot-plugin-asset',
      MCP_APP_SCHEME: 'openbot-mcp-app',
      dshHubProtocol: {},
      registerMarketSourceIpc: noop,
      registerGameMarketIpc: noop,
      registerSkinMaterialsIpc: noop,
      assertExecutionOpen: noop,
      app: { getPath: () => '/tmp' },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      uiText: zh => zh,
      currentState: { bots: [] },
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return noop;
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    }
  );

  // Instantiate all 8 non-IPC domain factories
  const factories = [
    ['plugin-hosts.js', 'createPluginHostsDomain'],
    ['smart-route.js', 'createSmartRouteDomain'],
    ['local-discovery.js', 'createLocalDiscoveryDomain'],
    ['workspace-service.js', 'createWorkspaceServiceDomain'],
    ['desktop-chat-runner.js', 'createDesktopChatRunnerDomain'],
    ['task-execution.js', 'createTaskExecutionDomain'],
    ['profile-vault-ops.js', 'createProfileVaultOpsDomain'],
    ['window-lifecycle.js', 'createWindowLifecycleDomain'],
  ];
  for (const [file, exportName] of factories) {
    const mod = require(path.join(DOMAINS_DIR, file));
    const api = mod[exportName](mockCtx);
    assert.ok(api && typeof api === 'object', `${file}:${exportName} must return an API object`);
    const fns = Object.values(api).filter(v => typeof v === 'function');
    assert.ok(fns.length >= 2, `${file}:${exportName} must return domain functions`);
  }

  // Register all 6 IPC domain modules cleanly with mock ipcMain & deps
  const { registerPluginHostsIpc } = require(path.join(DOMAINS_DIR, 'plugin-hosts.js'));
  const { registerDshAndMiscIpc } = require(path.join(DOMAINS_DIR, 'ipc-dsh-and-misc.js'));
  const { registerWorkspaceIpc } = require(path.join(DOMAINS_DIR, 'ipc-workspace.js'));
  const { registerBotsTasksIpc } = require(path.join(DOMAINS_DIR, 'ipc-bots-tasks.js'));
  const { registerMediaToolsIpc } = require(path.join(DOMAINS_DIR, 'ipc-media-tools.js'));
  const { registerSettingsModelsIpc } = require(path.join(DOMAINS_DIR, 'ipc-settings-models.js'));

  registerPluginHostsIpc({ ipcMain: mockIpcMain, ctx: mockCtx });
  registerDshAndMiscIpc({ ipcMain: mockIpcMain, ctx: mockCtx });
  const { unifiedReply, readDevelopmentPanorama } = registerWorkspaceIpc({ ipcMain: mockIpcMain, ctx: mockCtx });
  assert.equal(typeof unifiedReply, 'function');
  assert.equal(typeof readDevelopmentPanorama, 'function');
  registerBotsTasksIpc({ ipcMain: mockIpcMain, ctx: mockCtx, unifiedReply, readDevelopmentPanorama });
  registerMediaToolsIpc({ ipcMain: mockIpcMain, ctx: mockCtx });
  registerSettingsModelsIpc({ ipcMain: mockIpcMain, ctx: mockCtx });

  assert.ok(registeredHandles.size >= 500, `Expected >= 500 live registered IPC handles, got ${registeredHandles.size}`);
  assert.equal(registeredProtocols.length, 6, `Expected 6 custom protocols registered, got ${registeredProtocols.length}`);

  const requiredSpotCheckChannels = [
    'desktop-plugin:action',
    'desktop-plugin:import-local',
    'desktop-plugin:renderer-assets',
    'desktop-plugin:contribution',
    'plugin-bridge:invoke',
    'plugin-bridge:collect-slot-cards',
    'plugin-bridge:list-plugins',
    'n8n-workflows:action',
    'capture-plugin:status',
    'algorithm-lab:action',
    'computer:capabilities',
    'superterminal:invoke',
    'smart-route:action',
    'shared-dsh-workbench:catalog',
    'unified-workspace:state',
    'org-workspaces:state',
    'task:dispatch',
    'skills:center',
    'bot-health:harness',
    'mcp-app:open-view',
    'viewer:reveal',
    'system-permissions:status',
    'memory-migration:sources',
    'screen:list',
  ];
  for (const ch of requiredSpotCheckChannels) {
    assert.ok(registeredHandles.has(ch), `Expected live IPC channel "${ch}" to be registered`);
  }
});

test('integrated plugin-hosts seam routes live 4-gate pluginBridge IPC for all 4 built-in adapters and blocks L3 iframes', async () => {
  const registeredHandles = new Map();
  const mockIpcMain = {
    handle(channel, handler) { registeredHandles.set(channel, handler); },
    removeHandler(channel) { registeredHandles.delete(channel); },
  };
  const mockMainFrame = { url: 'file:///Applications/BotStudio/renderer/index.html', routingId: 1, parent: null };
  const mockWebContents = { id: 42, mainFrame: mockMainFrame, getURL: () => mockMainFrame.url };
  const mockCtx = {
    __dirname: REPO_ROOT,
    ipcMain: mockIpcMain,
    win: { isDestroyed: () => false, webContents: mockWebContents },
    app: { getPath: () => '/tmp' },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    uiText: zh => zh,
    assertExecutionOpen: () => {},
    currentState: { bots: [] },
    n8nWorkflowsOperations: new Set(),
    n8nWorkflowsHost: null,
    desktopPluginHost: null,
  };

  const domain = require(path.join(DOMAINS_DIR, 'plugin-hosts.js')).createPluginHostsDomain(mockCtx);
  domain.registerPluginHostsIpc({ ipcMain: mockIpcMain, ctx: mockCtx });

  const trustedEvent = { sender: mockWebContents, senderFrame: mockMainFrame, callerTier: 'L1', isMainFrame: true };
  const plugins = await registeredHandles.get('plugin-bridge:list-plugins')(trustedEvent);
  const pluginIds = plugins.map(p => p.id).sort();
  assert.deepEqual(pluginIds, ['bot-health-views', 'n8n-workflows', 'reflection-class-skill', 'skill-center']);

  const healthCards = await registeredHandles.get('plugin-bridge:collect-slot-cards')(trustedEvent, { slotId: 'health-center' });
  assert.ok(Array.isArray(healthCards.cards) && healthCards.cards.length >= 3, 'Expected health-center cards from integrated adapters');

  const l3Event = {
    sender: mockWebContents,
    senderFrame: { url: 'about:srcdoc', origin: 'null', parent: mockMainFrame, sandboxed: true },
    callerTier: 'L3',
    isSandboxedIframe: true,
  };
  await assert.rejects(
    registeredHandles.get('plugin-bridge:invoke')(l3Event, { pluginId: 'skill-center', method: 'summary', args: {} }),
    { code: 'PLUGIN_RPC_L3_FORBIDDEN' }
  );

  await domain.closePluginHosts();
  assert.equal(registeredHandles.has('plugin-bridge:invoke'), false);
});
