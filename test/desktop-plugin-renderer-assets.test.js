'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, sign } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, manifest } = require('./desktop-plugin-fixture');
const {
  CATALOG_SCHEMA, RENDERER_ASSET_CAPABILITY, TRUSTED_RENDERER_BUNDLE_CAPABILITY, RENDERER_ASSET_KEY, canonical, validateManifest, verifyCatalog,
} = require('../src/desktop-plugin-contract');
const { createDesktopPluginManager } = require('../src/desktop-plugin-manager');
const { createDesktopPluginRendererAssets } = require('../src/desktop-plugin-renderer-assets');

const pin = (name, contents) => ({
  path: 'renderer/' + name,
  bytes: Buffer.byteLength(contents),
  sha256: createHash('sha256').update(contents).digest('hex'),
});
const renderer = (scripts = [], styles = []) => ({
  requiredHostCapabilities: [RENDERER_ASSET_CAPABILITY],
  rendererAssets: { scripts, styles },
});

test('renderer manifest preserves order and restricts pins to the three first-party surfaces', () => {
  const scripts = [pin('z-runtime.js', 'first'), pin('a-ui.js', 'second')];
  const styles = [pin('surface.css', 'body{}')];
  const valid = renderer(scripts, styles);
  for (const id of ['superterminal', 'desktop-capture', 'virtual-office']) {
    assert.deepEqual(validateManifest(manifest('1.0.0', { id, ...valid })).rendererAssets, { scripts, styles });
  }
  assert.throws(() => validateManifest(manifest('1.0.0', valid)), /cannot provide/);
  assert.throws(() => validateManifest(manifest('1.0.0', {
    id: 'virtual-office', rendererAssets: valid.rendererAssets,
  })), /cannot provide/);
  assert.throws(() => validateManifest(manifest('1.0.0', {
    id: 'virtual-office', ...renderer([scripts[0], scripts[0]], []),
  })), /Duplicate plugin entries/);
  for (const name of ['../read.js', 'nested/read.js', 'page.html', 'ui.js?xx', 'l%65af.js']) {
    assert.throws(() => validateManifest(manifest('1.0.0', {
      id: 'virtual-office', ...renderer([pin(name, 'a')], []),
    })), /Invalid renderer asset pin/);
  }
  assert.equal(validateManifest(manifest('1.0.0', { id: 'desktop-capture' })).rendererAssets, undefined);
});

test('signed resource admission, legacy update, active generation and uninstall boundaries', async t => {
  const context = await fixture(t);
  const id = 'desktop-capture';
  const keys = [{ ...context.keys[0], id: RENDERER_ASSET_KEY, publisher: 'openbot', pluginIds: [id] }];
  function signed(releases, sequence) {
    const time = Date.now();
    const envelope = {
      schema: CATALOG_SCHEMA,
      keyId: RENDERER_ASSET_KEY,
      payload: {
        publisher: 'openbot', channel: 'stable', sequence, issuedAt: time - 1000, expiresAt: time + 3600000,
        releases, minimumVersions: {}, revocations: [],
      },
    };
    return { ...envelope, signature: sign(null, Buffer.from(canonical(envelope)), context.privateKey).toString('base64') };
  }

  const legacy = context.archive('1.0.0', { manifest: { id } });
  const script = 'window.exampleSurface = true;';
  const css = '.example { display: none; }';
  const surface = renderer([pin('runtime.js', script)], [pin('surface.css', css)]);
  const current = context.archive('1.0.1', {
    manifest: { id, ...surface },
    files: { 'renderer/runtime.js': script, 'renderer/surface.css': css },
  });
  const corrupt = context.archive('1.0.2', {
    manifest: { id, ...surface },
    files: { 'renderer/runtime.js': 'tampered', 'renderer/surface.css': css },
  });
  const untrusted = context.sign([current.release]);
  assert.throws(() => verifyCatalog(untrusted, {
    keys: [{ ...context.keys[0], pluginIds: [id] }],
  }), /require the Bot Studio publisher/);

  const manager = await createDesktopPluginManager({
    home: context.home,
    trust: { keys, catalogs: [] },
    host: { capabilities: [RENDERER_ASSET_CAPABILITY] },
  });
  context.cleanup.push(() => manager.close());
  const commit = async (operation, options) => manager.commit((await manager.prepare(id, operation, options)).token);
  let owner = {};
  const assets = createDesktopPluginRendererAssets({
    getBinding: requested => manager.service.binding(requested),
    getOwner: () => owner,
  });
  const request = (url, method = 'GET') => assets.response(new Request(url, { method }));

  assert.equal(assets.describe(id), null);
  await manager.service.acceptCatalog(signed([legacy.release], 1));
  await commit('install', { sourcePath: legacy.file });
  await commit('enable');
  assert.equal(manager.status(id).version, '1.0.0');
  assert.equal(assets.describe(id), null);

  await manager.service.acceptCatalog(signed([legacy.release, current.release], 2));
  await commit('update', { sourcePath: current.file });
  const first = assets.describe(id);
  const [initialScript] = first.scripts;
  const [style] = first.styles;
  assert.equal(first.version, '1.0.1');
  assert.equal(first.pluginId, id);
  assert.match(first.releaseDigest, /^[a-f0-9]{64}$/);
  assert.equal(await request(initialScript).text(), script);
  assert.equal(request(initialScript).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(await request(style).text(), css);
  assert.equal(request(style).headers.get('cache-control'), 'no-store');
  assert.equal(request(initialScript, 'POST').status, 405);
  assert.equal(request(initialScript + '?source=other').status, 404);
  assert.equal(request(initialScript.replace('/runtime.js', '/worker.cjs')).status, 404);
  assert.equal(request(initialScript.replace(first.releaseDigest, 'a'.repeat(64))).status, 404);

  owner = {};
  assert.equal(request(initialScript).status, 404);
  const [renewed] = assets.describe(id).scripts;
  assert.notEqual(initialScript, renewed);
  assert.equal(await request(renewed).text(), script);

  await manager.service.acceptCatalog(signed([legacy.release, current.release, corrupt.release], 3));
  await assert.rejects(manager.prepare(id, 'update', { sourcePath: corrupt.file }), /signed pin/);
  assert.equal(manager.status(id).version, '1.0.1');
  assert.equal(await request(renewed).text(), script);

  const binding = manager.service.binding(id);
  const installedAsset = path.join(binding.record.receipt.bundlePath, 'renderer', 'runtime.js');
  fs.chmodSync(installedAsset, 0o600);
  fs.writeFileSync(installedAsset, 'tampered');
  fs.chmodSync(installedAsset, 0o400);
  assert.throws(() => assets.describe(id), /signed pin/);
  assert.equal(request(renewed).status, 404);
  fs.chmodSync(installedAsset, 0o600);
  fs.writeFileSync(installedAsset, script);
  fs.chmodSync(installedAsset, 0o400);

  await commit('disable');
  assert.equal(assets.describe(id), null);
  assert.equal(request(renewed).status, 404);
  await commit('uninstall');
  assert.equal(assets.describe(id), null);
  assert.equal(manager.status(id).installed, false);
});

test('official openbot root-signed plugin with trusted-renderer-bundle loads dynamically without hardcoding plugin ID', async t => {
  const context = await fixture(t);
  const newId = 'n8n-workflows';
  const keys = [{ ...context.keys[0], id: RENDERER_ASSET_KEY, publisher: 'openbot', allowAllOfficialPlugins: true, pluginIds: [] }];
  function signed(releases, sequence) {
    const time = Date.now();
    const envelope = {
      schema: CATALOG_SCHEMA,
      keyId: RENDERER_ASSET_KEY,
      payload: {
        publisher: 'openbot', channel: 'stable', sequence, issuedAt: time - 1000, expiresAt: time + 3600000,
        releases, minimumVersions: {}, revocations: [],
      },
    };
    return { ...envelope, signature: sign(null, Buffer.from(canonical(envelope)), context.privateKey).toString('base64') };
  }

  const script = 'window.n8nSurface = true;';
  const css = '.n8n-panel { color: inherit; }';
  const manifestExtras = {
    id: newId,
    capabilities: ['example.read', TRUSTED_RENDERER_BUNDLE_CAPABILITY],
    requiredHostCapabilities: [RENDERER_ASSET_CAPABILITY],
    rendererAssets: {
      scripts: [pin('n8n-ui.js', script)],
      styles: [pin('n8n-ui.css', css)],
    },
  };
  const pkg = context.archive('1.0.0', {
    manifest: manifestExtras,
    files: { 'renderer/n8n-ui.js': script, 'renderer/n8n-ui.css': css },
  });

  // Third-party publisher attempting to use trusted-renderer-bundle is STILL rejected
  assert.throws(() => verifyCatalog(context.sign([pkg.release]), {
    keys: [{ ...context.keys[0], pluginIds: [newId] }],
  }), /require the Bot Studio publisher/);

  const manager = await createDesktopPluginManager({
    home: context.home,
    trust: { keys, catalogs: [] },
    host: { capabilities: [RENDERER_ASSET_CAPABILITY] },
  });
  context.cleanup.push(() => manager.close());
  const commit = async (operation, options) => manager.commit((await manager.prepare(newId, operation, options)).token);
  const owner = {};
  const assets = createDesktopPluginRendererAssets({
    getBinding: requested => manager.service.binding(requested),
    getOwner: () => owner,
  });

  await manager.service.acceptCatalog(signed([pkg.release], 1));
  await commit('install', { sourcePath: pkg.file });
  await commit('enable');

  const desc = assets.describe(newId);
  assert.equal(desc.pluginId, newId);
  assert.match(desc.scripts[0], /^openbot-desktop-assets:\/\/n8n-workflows\//);
  const res = assets.response(new Request(desc.scripts[0], { method: 'GET' }));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), script);
});
