'use strict';

const { randomBytes } = require('node:crypto');
const path = require('node:path');
const {
  RENDERER_ASSET_KEY,
  isTrustedRendererAssetManifest,
  id: validatePluginId,
} = require('./desktop-plugin-contract');
const { readPinnedPluginFile } = require('./plugin-pinned-file');

const SCHEME = 'openbot-desktop-assets';
const assetRequest = /^openbot-desktop-assets:\/\/([a-z][a-z0-9]*(?:[.-][a-z0-9]+)*)\/(0|[1-9][0-9]{0,15})\/([a-f0-9]{64})\/([a-f0-9]{64})\/([a-z0-9][a-z0-9._-]{0,94})$/;

function createDesktopPluginRendererAssets({ getBinding, getOwner, assertOpen = () => {} }) {
  const grants = new Map();

  function active(pluginId) {
    assertOpen();
    let binding;
    try {
      binding = getBinding(pluginId);
    } catch (error) {
      if (error?.code === 'DESKTOP_PLUGIN_DISABLED') return null;
      throw error;
    }
    const record = binding?.record;
    const manifest = record?.release?.manifest;
    if (manifest?.id !== pluginId || !manifest.rendererAssets) return null;
    if (record.publisher !== 'openbot' || record.signedCatalog?.keyId !== RENDERER_ASSET_KEY ||
        !isTrustedRendererAssetManifest(manifest) || manifest.runtime?.nativeAddons !== false) {
      throw Object.assign(new Error('Desktop renderer assets lack their publisher authorization'), { code: 'DESKTOP_PLUGIN_UNTRUSTED' });
    }
    return binding;
  }

  function describe(pluginId) {
    validatePluginId(pluginId);
    const owner = getOwner();
    const binding = owner ? active(pluginId) : null;
    if (!binding) {
      grants.delete(pluginId);
      return null;
    }

    const { epoch, releaseDigest } = binding;
    let grant = grants.get(pluginId);
    if (!grant || grant.owner !== owner || grant.epoch !== epoch || grant.releaseDigest !== releaseDigest) {
      grant = { owner, epoch, releaseDigest, token: randomBytes(32).toString('hex') };
      grants.set(pluginId, grant);
    }
    const { version, rendererAssets } = binding.record.release.manifest;
    const base = SCHEME + '://' + pluginId + '/' + epoch + '/' + releaseDigest + '/' + grant.token + '/';
    const url = asset => base + path.posix.basename(asset.path);
    return {
      pluginId,
      version,
      epoch,
      releaseDigest,
      scripts: rendererAssets.scripts.map(url),
      styles: rendererAssets.styles.map(url),
    };
  }

  function response(request) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
    const unavailable = () => new Response(null, { status: 404 });
    const match = assetRequest.exec(request.url);
    if (!match) return unavailable();
    const [, pluginId, epoch, releaseDigest, token, name] = match;
    const extension = path.posix.extname(name);
    if (extension !== '.js' && extension !== '.css') return unavailable();
    const grant = grants.get(pluginId);
    if (!grant || getOwner() !== grant.owner || String(grant.epoch) !== epoch ||
        grant.releaseDigest !== releaseDigest || grant.token !== token) return unavailable();

    try {
      const binding = active(pluginId);
      if (!binding || binding.epoch !== grant.epoch || binding.releaseDigest !== releaseDigest) return unavailable();
      const { rendererAssets } = binding.record.release.manifest;
      const pins = extension === '.js' ? rendererAssets.scripts : rendererAssets.styles;
      const asset = pins.find(pin => pin.path === 'renderer/' + name);
      if (!asset) return unavailable();
      const bytes = readPinnedPluginFile(path.join(binding.record.receipt.bundlePath, asset.path), asset);
      return new Response(bytes, {
        headers: {
          'content-type': extension === '.js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    } catch (_) {
      return unavailable();
    }
  }

  return Object.freeze({ describe, response, clear: () => grants.clear() });
}

module.exports = { SCHEME, createDesktopPluginRendererAssets };
