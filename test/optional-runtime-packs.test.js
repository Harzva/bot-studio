'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

const {
  OPTIONAL_PACK_SCHEMA,
  OPTIONAL_PACK_IDS,
  OPTIONAL_RUNTIME_PACKS,
  OPTIONAL_UI_PLUGIN_PACKS,
  packDirectoryFor,
  validateOptionalPackManifest,
  verifyInstalledOptionalPack,
  resolveOptionalPackPath,
  resolveOptionalPackModule,
  getOptionalPackStatus,
  listOptionalPackStatuses,
} = require('../src/optional-runtime-packs');
const { createCuaDriverClient } = require('../src/cua-driver-client');
const { FeishuManager } = require('../src/feishu-manager');
const { NodeBrowserWindows } = require('../src/node-browser-window');
const { Config } = require('../src/config');

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

function makeTempRoot(t, prefix = 'optional-packs-test-') {
  const base = fs.realpathSync(process.env.TMPDIR || os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeInstalledPack(userDataDir, packId, {
  modules,
  extraFiles = [],
  manifestOverrides = {},
  version = '1.0.0',
  platforms = [process.platform],
  architectures = [process.arch],
  nativeAddons = false,
} = {}) {
  const packDir = packDirectoryFor(userDataDir, packId);
  fs.mkdirSync(packDir, { recursive: true, mode: 0o755 });
  const manifestModules = {};
  const manifestFiles = [];

  for (const [modName, spec] of Object.entries(modules)) {
    const abs = path.join(packDir, spec.entry);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o755 });
    const bytes = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content, 'utf8');
    fs.writeFileSync(abs, bytes, { mode: spec.executable ? 0o755 : 0o644 });
    const digest = sha256(bytes);
    manifestModules[modName] = {
      entry: spec.entry,
      format: spec.format || 'cjs',
      bytes: bytes.length,
      sha256: digest,
    };
    manifestFiles.push({
      path: spec.entry,
      bytes: bytes.length,
      sha256: digest,
      ...(spec.executable ? { executable: true } : {}),
    });
  }

  for (const extra of extraFiles) {
    const abs = path.join(packDir, extra.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o755 });
    const bytes = Buffer.isBuffer(extra.content) ? extra.content : Buffer.from(extra.content, 'utf8');
    fs.writeFileSync(abs, bytes, { mode: extra.executable ? 0o755 : 0o644 });
    manifestFiles.push({
      path: extra.path,
      bytes: bytes.length,
      sha256: sha256(bytes),
      ...(extra.executable ? { executable: true } : {}),
    });
  }

  const manifest = {
    schema: OPTIONAL_PACK_SCHEMA,
    id: packId,
    name: OPTIONAL_RUNTIME_PACKS[packId].name,
    version,
    hostApi: '^1.1.0',
    platforms,
    architectures,
    minimumOS: {},
    runtime: { kind: 'node-process', node: '>=22 <26', nativeAddons },
    estimatedSavingsBytes: OPTIONAL_RUNTIME_PACKS[packId].estimatedSavingsBytes,
    modules: manifestModules,
    files: manifestFiles,
    ...manifestOverrides,
  };

  fs.writeFileSync(path.join(packDir, 'pack-manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o644 });
  return { packDir, manifest };
}

test('registry exposes 4 external runtime packs and 6 lazy UI plugin packs with savings and MCP/slot surfaces', () => {
  assert.deepEqual(OPTIONAL_PACK_IDS, ['cua', 'local-voice', 'feishu-channel', 'browser-automation']);
  assert.deepEqual(OPTIONAL_RUNTIME_PACKS.cua.modules, ['@trycua/cua-driver', 'cua-driver']);
  assert(OPTIONAL_RUNTIME_PACKS.cua.deduplicates.includes('vendor/cua-driver'));
  assert(OPTIONAL_RUNTIME_PACKS.cua.estimatedSavingsMb > 130);
  assert.deepEqual(OPTIONAL_RUNTIME_PACKS['local-voice'].modules, ['sherpa-onnx-node', 'opusscript']);
  assert(OPTIONAL_RUNTIME_PACKS['local-voice'].estimatedSavingsMb > 30);
  assert.deepEqual(OPTIONAL_RUNTIME_PACKS['feishu-channel'].modules, ['@larksuiteoapi/node-sdk']);
  assert(OPTIONAL_RUNTIME_PACKS['feishu-channel'].estimatedSavingsMb > 25);
  assert.deepEqual(OPTIONAL_RUNTIME_PACKS['browser-automation'].modules, ['playwright-core']);
  assert(OPTIONAL_RUNTIME_PACKS['browser-automation'].estimatedSavingsMb > 10);

  const uiIds = Object.keys(OPTIONAL_UI_PLUGIN_PACKS);
  assert.deepEqual(uiIds, ['superterminal', 'desktop-capture', 'virtual-office', 'game-space', 'hardware', 'org-and-meetings']);
  for (const id of uiIds) {
    const entry = OPTIONAL_UI_PLUGIN_PACKS[id];
    assert.equal(entry.id, id);
    assert(Number.isSafeInteger(entry.estimatedSavingsBytes) && entry.estimatedSavingsBytes > 0);
    assert(typeof entry.estimatedSavingsMb === 'number' && entry.estimatedSavingsMb > 0);
    assert(Array.isArray(entry.surfaces.slots) && entry.surfaces.slots.length > 0);
    assert(Array.isArray(entry.surfaces.mcpTools) && entry.surfaces.mcpTools.length > 0);
  }
  assert(OPTIONAL_UI_PLUGIN_PACKS.hardware.runtimePackDependencies.includes('local-voice'));
});

test('checked-in pack-manifest.json files validate and pack-optional-plugins.mjs --check produces accurate footprint report', async t => {
  const root = path.resolve(__dirname, '..');
  for (const packId of OPTIONAL_PACK_IDS) {
    const manifestPath = path.join(root, OPTIONAL_RUNTIME_PACKS[packId].manifestRelativePath);
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const validated = validateOptionalPackManifest(raw, packId);
    assert.equal(validated.id, packId);
  }

  const outDir = makeTempRoot(t, 'pack-report-');
  const { verifyAndMeasureOptionalPacks } = await import('../scripts/pack-optional-plugins.mjs');
  const report = verifyAndMeasureOptionalPacks({ rootDir: root, outDir, check: true });
  assert.equal(report.allValid, true);
  assert.equal(report.runtimeTotals.packCount, 4);
  assert.equal(report.uiTotals.packCount, 6);
  assert(report.runtimeTotals.measuredFootprintBytes > 200 * 1024 * 1024);
  assert(fs.existsSync(path.join(outDir, 'optional-packs-report.json')));
  for (const packId of OPTIONAL_PACK_IDS) {
    assert(fs.existsSync(path.join(outDir, `${packId}-manifest-check.json`)));
  }

  // Tampering a copied manifest in a temp repo must fail --check.
  const fakeRepo = makeTempRoot(t, 'pack-bad-repo-');
  fs.mkdirSync(path.join(fakeRepo, 'plugins/optional-packs/cua'), { recursive: true });
  for (const packId of OPTIONAL_PACK_IDS) {
    fs.mkdirSync(path.join(fakeRepo, 'plugins/optional-packs', packId), { recursive: true });
    fs.copyFileSync(
      path.join(root, 'plugins/optional-packs', packId, 'pack-manifest.json'),
      path.join(fakeRepo, 'plugins/optional-packs', packId, 'pack-manifest.json'),
    );
  }
  fs.mkdirSync(path.join(fakeRepo, 'vendor/cua-driver'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'vendor/cua-driver/cua-driver'), 'corrupted-bytes', { mode: 0o755 });
  const badReport = verifyAndMeasureOptionalPacks({ rootDir: fakeRepo, check: true });
  assert.equal(badReport.allValid, false);
  assert.equal(badReport.runtimePacks.find(p => p.id === 'cua').valid, false);
});

test('resolveOptionalPackModule prefers verified external pack, falls back to fallbackRequire, and fails closed when neither exists', t => {
  const userDataDir = makeTempRoot(t, 'resolve-order-');
  const emptyUserData = makeTempRoot(t, 'resolve-empty-');

  // 1. Verified installed pack takes precedence over fallbackRequire.
  writeInstalledPack(userDataDir, 'feishu-channel', {
    modules: {
      '@larksuiteoapi/node-sdk': {
        entry: 'node_modules/@larksuiteoapi/node-sdk/lib/index.js',
        content: 'module.exports = { origin: "external-pack" };\n',
      },
    },
  });
  let fallbackCalls = 0;
  const fromPack = resolveOptionalPackModule('feishu-channel', '@larksuiteoapi/node-sdk', {
    userDataDir,
    fallbackRequire: () => {
      fallbackCalls++;
      return { origin: 'fallback' };
    },
  });
  assert.equal(fromPack.origin, 'external-pack');
  assert.equal(fallbackCalls, 0);

  // 2. When pack is absent, falls back to fallbackRequire.
  const fromFallback = resolveOptionalPackModule('feishu-channel', '@larksuiteoapi/node-sdk', {
    userDataDir: emptyUserData,
    fallbackRequire: mod => ({ origin: 'fallback', mod }),
  });
  assert.deepEqual(fromFallback, { origin: 'fallback', mod: '@larksuiteoapi/node-sdk' });

  // 3. When neither installed pack nor fallbackRequire is present, fails closed.
  assert.throws(
    () => resolveOptionalPackModule('feishu-channel', '@larksuiteoapi/node-sdk', { userDataDir: emptyUserData }),
    error => {
      assert.equal(error.code, 'OPTIONAL_PACK_NOT_INSTALLED');
      assert.equal(error.packId, 'feishu-channel');
      assert.equal(typeof error.installHint, 'string');
      assert(error.installHint.includes('feishu-channel'));
      return true;
    },
  );

  // 4. Missing-module errors from fallbackRequire also convert cleanly to OPTIONAL_PACK_NOT_INSTALLED.
  assert.throws(
    () => resolveOptionalPackModule('browser-automation', 'playwright-core', {
      userDataDir: emptyUserData,
      fallbackRequire: () => {
        const err = new Error('Cannot find module playwright-core');
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      },
    }),
    { code: 'OPTIONAL_PACK_NOT_INSTALLED', packId: 'browser-automation' },
  );
});

test('security invariants reject tampered bytes, symlinks, traversal, unsafe permissions, and bad manifests without falling back', t => {
  const neverCalledFallback = () => {
    assert.fail('fallbackRequire must NEVER run when an installed pack fails verification');
  };

  // Tampered module bytes
  {
    const userDataDir = makeTempRoot(t, 'sec-tamper-');
    const { packDir } = writeInstalledPack(userDataDir, 'browser-automation', {
      modules: {
        'playwright-core': {
          entry: 'node_modules/playwright-core/index.js',
          content: 'module.exports = { chromium: {} };\n',
        },
      },
    });
    fs.appendFileSync(path.join(packDir, 'node_modules/playwright-core/index.js'), '// tampered\n');
    assert.throws(
      () => resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir, fallbackRequire: neverCalledFallback }),
      { code: 'OPTIONAL_PACK_INTEGRITY' },
    );
    const status = getOptionalPackStatus('browser-automation', { userDataDir });
    assert.equal(status.state, 'invalid');
    assert.equal(status.verified, false);
    assert.equal(status.errorCode, 'OPTIONAL_PACK_INTEGRITY');
  }

  // Symlinked entry file or pack dir
  {
    const userDataDir = makeTempRoot(t, 'sec-symlink-');
    const { packDir } = writeInstalledPack(userDataDir, 'browser-automation', {
      modules: {
        'playwright-core': {
          entry: 'node_modules/playwright-core/index.js',
          content: 'module.exports = { chromium: {} };\n',
        },
      },
    });
    const externalTarget = path.join(userDataDir, 'outside.js');
    fs.copyFileSync(path.join(packDir, 'node_modules/playwright-core/index.js'), externalTarget);
    fs.unlinkSync(path.join(packDir, 'node_modules/playwright-core/index.js'));
    fs.symlinkSync(externalTarget, path.join(packDir, 'node_modules/playwright-core/index.js'));
    assert.throws(
      () => resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir, fallbackRequire: neverCalledFallback }),
      { code: 'OPTIONAL_PACK_UNTRUSTED' },
    );

    const linkedUserData = path.join(makeTempRoot(t, 'sec-link-parent-'), 'linked-ud');
    fs.symlinkSync(userDataDir, linkedUserData);
    assert.throws(
      () => resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir: linkedUserData, fallbackRequire: neverCalledFallback }),
      { code: 'OPTIONAL_PACK_UNTRUSTED' },
    );
  }

  // Path traversal in manifest
  {
    const userDataDir = makeTempRoot(t, 'sec-traversal-');
    const { packDir, manifest } = writeInstalledPack(userDataDir, 'browser-automation', {
      modules: {
        'playwright-core': {
          entry: 'node_modules/playwright-core/index.js',
          content: 'module.exports = { chromium: {} };\n',
        },
      },
    });
    manifest.modules['playwright-core'].entry = '../outside.js';
    fs.writeFileSync(path.join(packDir, 'pack-manifest.json'), JSON.stringify(manifest));
    assert.throws(
      () => verifyInstalledOptionalPack('browser-automation', { userDataDir }),
      { code: 'OPTIONAL_PACK_UNTRUSTED' },
    );
  }

  // World/group-writable pack directory
  {
    const userDataDir = makeTempRoot(t, 'sec-perms-');
    const { packDir } = writeInstalledPack(userDataDir, 'browser-automation', {
      modules: {
        'playwright-core': {
          entry: 'node_modules/playwright-core/index.js',
          content: 'module.exports = { chromium: {} };\n',
        },
      },
    });
    fs.chmodSync(packDir, 0o777);
    t.after(() => { try { fs.chmodSync(packDir, 0o755); } catch {} });
    assert.throws(
      () => resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir, fallbackRequire: neverCalledFallback }),
      { code: 'OPTIONAL_PACK_UNTRUSTED' },
    );
  }

  // Incompatible platform & prototype pollution in JSON
  {
    const userDataDir = makeTempRoot(t, 'sec-compat-');
    const foreignPlatform = process.platform === 'darwin' ? 'win32' : 'darwin';
    writeInstalledPack(userDataDir, 'browser-automation', {
      platforms: [foreignPlatform],
      modules: {
        'playwright-core': {
          entry: 'node_modules/playwright-core/index.js',
          content: 'module.exports = { chromium: {} };\n',
        },
      },
    });
    assert.throws(
      () => resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir, fallbackRequire: neverCalledFallback }),
      { code: 'OPTIONAL_PACK_INCOMPATIBLE' },
    );
  }

  {
    const rawWithProto = JSON.parse('{"__proto__":{"polluted":true},"schema":"openbot.optional-runtime-pack/1","id":"cua"}');
    assert.throws(() => validateOptionalPackManifest(rawWithProto, 'cua'), { code: 'OPTIONAL_PACK_INVALID' });
  }
});

test('cua-driver-client resolves SDK and binary from verified external cua pack and fails closed when uninstalled', async t => {
  const root = makeTempRoot(t, 'cua-pack-hook-');
  const userDataDir = path.join(root, 'ud');
  const stateRoot = fs.realpathSync(fs.mkdtempSync('/tmp/cua-p-'));
  fs.chmodSync(stateRoot, 0o700);
  t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
  fs.mkdirSync(userDataDir, { mode: 0o700 });

  const binaryBytes = Buffer.from('#!/bin/sh\nexit 0\n');
  const binaryHash = sha256(binaryBytes);
  const sdkSource = `
    const net = require('node:net');
    let server, resolveExit;
    const exitPromise = new Promise(r => { resolveExit = r; });
    exports.EmbeddedPermissionMode = { Standard: 0 };
    exports.EmbeddedCuaDriverHost = {
      withOptions(opts) {
        return {
          async start() {
            server = net.createServer();
            await new Promise((res, rej) => { server.once('error', rej); server.listen(opts.socketPath, res); });
            return { generation: 'pack-g1', pid: 9999, driverVersion: '0.38.0', contractVersion: '1', mcpProtocolVersion: '2024-11-05', socketPath: opts.socketPath };
          },
          async stop() {
            if (server && server.listening) await new Promise(res => server.close(res));
            resolveExit({ generation: 'pack-g1', success: true, code: 0 });
          },
          waitForExit() {
            return exitPromise;
          },
          uniffiDestroy() {},
        };
      }
    };
    exports.CuaDriver = {
      connect() {
        return {
          callTool: async (name) => ({ text: name, images: [], isError: false, structuredJson: '{"ok":true}' }),
          uniffiDestroy() {},
        };
      }
    };
  `;

  writeInstalledPack(userDataDir, 'cua', {
    nativeAddons: true,
    version: '0.38.0',
    modules: {
      '@trycua/cua-driver': {
        entry: 'node_modules/@trycua/cua-driver/dist/index.js',
        format: 'esm',
        content: sdkSource,
      },
      'cua-driver': {
        entry: 'bin/cua-driver',
        format: 'binary',
        content: binaryBytes,
        executable: true,
      },
    },
  });

  // Start without a bundled runtimeRoot — resolves both binary & SDK from external cua pack.
  const client = createCuaDriverClient({
    userDataDir,
    stateRoot,
    hostBundleId: 'com.openbot.packtest',
    testHooks: { binarySha256: binaryHash },
  });
  t.after(() => client.close().catch(() => {}));
  const started = await client.start();
  assert.equal(started.generation, 'pack-g1');
  const res = await client.callTool('list_apps', {});
  assert.equal(res.text, 'list_apps');
  const closed = await client.close();
  assert.equal(closed.confirmed, true);

  // When neither runtimeRoot nor installed cua pack nor local SDK exists, fail closed honestly.
  const emptyUd = path.join(root, 'empty-ud');
  fs.mkdirSync(emptyUd, { mode: 0o700 });
  const missingClient = createCuaDriverClient({
    userDataDir: emptyUd,
    stateRoot,
    hostBundleId: 'com.openbot.packtest',
    testHooks: {
      binarySha256: binaryHash,
      fallbackRequire: () => {
        const err = new Error('not found');
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      },
    },
  });
  await assert.rejects(missingClient.start(), { code: 'OPTIONAL_PACK_NOT_INSTALLED', packId: 'cua' });
});

test('FeishuManager uses external feishu-channel pack when installed and surfaces OPTIONAL_PACK_NOT_INSTALLED when missing', async t => {
  const home = makeTempRoot(t, 'feishu-pack-hook-');
  writeInstalledPack(home, 'feishu-channel', {
    modules: {
      '@larksuiteoapi/node-sdk': {
        entry: 'node_modules/@larksuiteoapi/node-sdk/lib/index.js',
        content: `
          exports.Domain = { Feishu: 'pack-domain' };
          exports.defaultHttpInstance = { request: async () => ({}) };
          exports.Client = class {
            constructor() {
              this.auth = { v3: { tenantAccessToken: { internal: async () => ({ code: 0, tenant_access_token: 'pack-token' }) } } };
            }
          };
          exports.WSClient = class {};
          exports.EventDispatcher = class {};
        `,
      },
    },
  });

  const config = new Config(home);
  config.upsertProfile({ id: 'p', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture-key', model: 'm' });
  const state = { version: 6, primaryBotId: 'support', bots: [{ id: 'support', name: 'Support', model: 'm', harness: 'legacy', providerId: 'p' }] };
  const manager = new FeishuManager({ home, getState: () => state, config });
  t.after(() => manager.close());

  const saved = await manager.save({
    name: 'Pack Feishu',
    appId: 'cli_1234567890abcdef',
    appSecret: 'pack-secret-never-leak',
    botId: 'support',
    allowedUsers: ['ou_alice'],
    allowedGroups: [],
  });
  const probed = await manager.probe({ id: saved.status.connections[0].id });
  assert.equal(probed.health, true);

  // Missing external pack + failing fallbackRequire -> honest OPTIONAL_PACK_NOT_INSTALLED.
  const emptyHome = makeTempRoot(t, 'feishu-pack-missing-');
  const config2 = new Config(emptyHome);
  config2.upsertProfile({ id: 'p', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture-key', model: 'm' });
  const manager2 = new FeishuManager({
    home: emptyHome,
    getState: () => state,
    config: config2,
    fallbackRequire: () => {
      const err = new Error('missing');
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    },
  });
  t.after(() => manager2.close());
  const saved2 = await manager2.save({
    name: 'Missing Feishu',
    appId: 'cli_2234567890abcdef',
    appSecret: 'secret2',
    botId: 'support',
    allowedUsers: ['ou_alice'],
    allowedGroups: [],
  });
  await assert.rejects(
    manager2.probe({ id: saved2.status.connections[0].id }),
    { code: 'OPTIONAL_PACK_NOT_INSTALLED', packId: 'feishu-channel' },
  );
});

test('NodeBrowserWindows loads playwright-core from verified browser-automation pack and fails closed when missing', async t => {
  const root = makeTempRoot(t, 'browser-pack-hook-');
  const userDataDir = path.join(root, 'ud');
  const profilesDir = path.join(root, 'profiles');
  fs.mkdirSync(userDataDir, { mode: 0o700 });
  fs.mkdirSync(profilesDir, { mode: 0o700 });

  let launched = 0;
  writeInstalledPack(userDataDir, 'browser-automation', {
    modules: {
      'playwright-core': {
        entry: 'node_modules/playwright-core/index.js',
        content: `
          const { EventEmitter } = require('node:events');
          exports.chromium = {
            async launchPersistentContext() {
              const page = new EventEmitter();
              Object.assign(page, {
                mainFrame: () => ({ url: () => 'about:blank' }),
                url: () => 'about:blank',
                title: async () => 'PackPage',
                isClosed: () => false,
                close: async () => {},
              });
              const ctx = new EventEmitter();
              Object.assign(ctx, {
                pages: () => [page],
                newPage: async () => page,
                clearPermissions: async () => {},
                route: async () => {},
                newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }),
                close: async () => { ctx.emit('close'); },
              });
              return ctx;
            }
          };
        `,
      },
    },
  });

  const browser = new NodeBrowserWindows({
    dir: profilesDir,
    executablePath: process.execPath,
    userDataDir,
    fallbackRequire: () => {
      launched++;
      throw new Error('must not call fallbackRequire when pack is installed');
    },
  });
  t.after(() => browser.closeAll());
  const win = browser.createWindow('alpha');
  await win._ready;
  assert.equal(launched, 0);
  await browser.closeAll();

  const emptyUd = path.join(root, 'empty-ud');
  fs.mkdirSync(emptyUd, { mode: 0o700 });
  const missingBrowser = new NodeBrowserWindows({
    dir: path.join(root, 'profiles2'),
    executablePath: process.execPath,
    userDataDir: emptyUd,
    fallbackRequire: () => {
      const err = new Error('missing playwright-core');
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    },
  });
  t.after(() => missingBrowser.closeAll());
  const win2 = missingBrowser.createWindow('beta');
  await assert.rejects(win2._ready, { code: 'OPTIONAL_PACK_NOT_INSTALLED', packId: 'browser-automation' });
});

test('hardware-audio-worker loads sherpa-onnx-node and opusscript from verified local-voice pack and reports OPTIONAL_PACK_INTEGRITY if tampered', async t => {
  const root = makeTempRoot(t, 'voice-pack-hook-');
  const userDataDir = path.join(root, 'ud');
  const modelDir = path.join(root, 'models');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(userDataDir, { mode: 0o700 });
  fs.mkdirSync(workDir, { mode: 0o700 });

  const modelFiles = [
    ['asr/model.int8.onnx', 'asr-model'],
    ['asr/tokens.txt', 'a 0\n'],
    ['vad/silero_vad.onnx', 'vad-model'],
    ['kws/encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'kws-enc'],
    ['kws/decoder-epoch-13-avg-2-chunk-8-left-64.onnx', 'kws-dec'],
    ['kws/joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'kws-join'],
    ['kws/tokens.txt', 'x i\n'],
    ['kws/en.phone', 'HELLO HH EH L OW\n'],
  ];
  const manifestRows = [];
  for (const [rel, body] of modelFiles) {
    const abs = path.join(modelDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
    manifestRows.push({ path: rel, bytes: Buffer.byteLength(body), sha256: sha256(body) });
  }
  fs.writeFileSync(path.join(modelDir, 'manifest.json'), JSON.stringify({
    schema: 'openbot.hardware-audio-models/1',
    files: manifestRows,
  }));

  writeInstalledPack(userDataDir, 'local-voice', {
    nativeAddons: true,
    version: '1.13.8',
    modules: {
      'sherpa-onnx-node': {
        entry: 'node_modules/sherpa-onnx-node/sherpa-onnx.js',
        content: `
          exports.OfflineRecognizer = class {
            createStream() { return { acceptWaveform() {} }; }
            decode() {}
            getResult() { return { text: 'pack-ok' }; }
          };
          exports.Vad = class {
            reset() {}
            isDetected() { return false; }
            isEmpty() { return true; }
          };
          exports.KeywordSpotter = class {
            createStream() { return { acceptWaveform() {} }; }
            isReady() { return false; }
            getResult() { return { keyword: '' }; }
          };
        `,
      },
      opusscript: {
        entry: 'node_modules/opusscript/index.js',
        content: `
          class OpusScript {
            decode() { return Buffer.alloc(1920); }
            delete() {}
          }
          OpusScript.Application = { VOIP: 2048 };
          module.exports = OpusScript;
        `,
      },
    },
  });

  const workerFile = path.resolve(__dirname, '../src/hardware-audio-worker.js');
  const shutdownBuffer = new SharedArrayBuffer(4);
  const worker = new Worker(workerFile, {
    workerData: { modelDir, workDir, userDataDir, shutdownBuffer, wakeWindowMs: 5000 },
  });
  const messages = [];
  await new Promise((resolve, reject) => {
    worker.on('message', msg => {
      messages.push(msg);
      if (msg.type === 'ready') resolve();
      if (msg.type === 'fatal') reject(new Error(`Unexpected fatal: ${msg.code}`));
    });
    worker.on('error', reject);
  });
  assert(messages.some(m => m.type === 'ready'));
  worker.postMessage({ type: 'reset', epoch: 1, session: { sessionId: 's1', revision: 1, inputMode: 'ptt', wakeNames: [] }, suppressed: false });
  await new Promise(resolve => {
    const onMsg = msg => {
      if (msg.type === 'state' && msg.value?.ready) {
        worker.off('message', onMsg);
        resolve();
      }
    };
    worker.on('message', onMsg);
  });
  worker.postMessage({ type: 'shutdown' });
  await new Promise(resolve => worker.once('exit', resolve));

  // Tamper local-voice pack -> real Worker must fail closed with OPTIONAL_PACK_INTEGRITY.
  const tamperedPackDir = packDirectoryFor(userDataDir, 'local-voice');
  fs.appendFileSync(path.join(tamperedPackDir, 'node_modules/sherpa-onnx-node/sherpa-onnx.js'), '// bad\n');
  const worker2 = new Worker(workerFile, {
    workerData: { modelDir, workDir, userDataDir, shutdownBuffer: new SharedArrayBuffer(4), wakeWindowMs: 5000 },
  });
  const fatal = await new Promise((resolve, reject) => {
    worker2.on('message', msg => { if (msg.type === 'fatal') resolve(msg); });
    worker2.on('error', reject);
  });
  await new Promise(resolve => worker2.once('exit', resolve));
  assert.equal(fatal.code, 'OPTIONAL_PACK_INTEGRITY');

  const statuses = listOptionalPackStatuses({ userDataDir });
  assert.equal(statuses.find(s => s.packId === 'local-voice').state, 'invalid');
});
