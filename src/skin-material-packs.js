'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const catalog = require('./skin-material-packs-catalog.json');
const { readPinnedPluginFile } = require('./plugin-pinned-file');
const { BASE_URL } = require('./bot-studio-plugin-release');

const SKIN_MATERIAL_SCHEME = 'openbot-skin';
const MAX_MANIFEST_SIZE = 4 * 1024 * 1024;
const MAX_WEBP_SIZE = 128 * 1024;
const WEBP_DATA_PREFIX = 'data:image/webp;base64,';
const ASSET_REQUEST = /^\/(clay|felt)\/([a-f0-9]{64})\/([a-z0-9][a-z0-9-]*-(?:64|192)\.webp)$/;

function invalid(message) {
  return Object.assign(new Error(message), { code: 'SKIN_MATERIAL_INVALID' });
}

function objectKeysMatch(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function parseRasters(bytes, id) {
  const manifest = JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_MANIFEST_SIZE }).toString('utf8'));
  if (!objectKeysMatch(manifest, ['schemaVersion', 'id', 'seriesId', 'version', 'name', 'material', 'fallback', 'characters', 'characterSkins']) ||
      manifest.schemaVersion !== 'openbot.skin-pack/1.1' || manifest.id !== 'openbot.skin.material.' + id ||
      manifest.seriesId !== 'material-' + id || manifest.version !== '1.0.0' || typeof manifest.name !== 'string' ||
      manifest.material !== id || manifest.fallback !== 'vector' ||
      !Array.isArray(manifest.characters) || !manifest.characters.length || manifest.characters.length > 100 ||
      new Set(manifest.characters).size !== manifest.characters.length ||
      !manifest.characters.every(key => typeof key === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) ||
      !objectKeysMatch(manifest.characterSkins, manifest.characters)) {
    throw invalid('Invalid avatar material manifest');
  }
  const files = new Map();
  for (const character of manifest.characters) {
    const skins = manifest.characterSkins[character];
    if (!objectKeysMatch(skins, [id]) || !objectKeysMatch(skins[id], ['64', '192'])) {
      throw invalid('Avatar material requires both image sizes');
    }
    for (const [tier, uri] of Object.entries(skins[id])) {
      if (typeof uri !== 'string' || !uri.startsWith(WEBP_DATA_PREFIX) || uri.length > 2 * MAX_WEBP_SIZE) {
        throw invalid('Avatar material contains a non-WebP asset');
      }
      const encoded = uri.slice(WEBP_DATA_PREFIX.length);
      const file = Buffer.from(encoded, 'base64');
      if (file.length < 12 || file.length > MAX_WEBP_SIZE || file.toString('base64') !== encoded ||
          file.toString('ascii', 0, 4) !== 'RIFF' || file.readUInt32LE(4) !== file.length - 8 ||
          file.toString('ascii', 8, 12) !== 'WEBP') {
        throw invalid('Invalid material image');
      }
      files.set(character + '-' + tier + '.webp', file);
    }
  }
  return files;
}

function createSkinMaterialPacks({ home, fetchImpl = globalThis.fetch } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || path.resolve(home) !== home) {
    throw invalid('A physical avatar material directory is required');
  }
  const installed = new Map();
  let transport;
  let queue = Promise.resolve();

  function directory(create = false) {
    try {
      fs.lstatSync(home);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return false;
      if (fs.realpathSync(path.dirname(home)) !== path.dirname(home)) throw invalid('Invalid material store location');
      fs.mkdirSync(home, { mode: 0o700 });
    }
    if (fs.realpathSync(home) !== home || !fs.lstatSync(home).isDirectory()) throw invalid('Invalid material store location');
    return true;
  }

  function pinFor(id) {
    const pin = catalog.find(pack => pack.id === id);
    if (!pin) throw invalid('Unknown avatar material');
    return pin;
  }

  function serial(action) {
    const pending = queue.then(action);
    queue = pending.catch(() => {});
    return pending;
  }

  let available = false;
  try { available = directory(); } catch (_) {
    // Invalid optional storage cannot block the rest of the Studio.
  }
  if (available) {
    for (const pin of catalog) {
      try {
        const bytes = readPinnedPluginFile(path.join(home, pin.file), pin);
        installed.set(pin.id, parseRasters(bytes, pin.id));
      } catch (_) {
        // A missing or damaged pack leaves the vector avatar available.
      }
    }
  }

  function status() {
    return catalog.map(({ id, bytes, sha256 }) => ({ id, bytes, sha256, installed: installed.has(id) }));
  }

  function install(id, { sourcePath } = {}) {
    return serial(async () => {
      const pin = pinFor(id);
      if (installed.has(id)) return status();
      let bytes;
      if (sourcePath === undefined) {
        if (!transport) {
          const { createPluginAssetTransport, GITHUB_RELEASE_ORIGINS } = require('./plugin-asset-transport');
          transport = createPluginAssetTransport({ fetch: fetchImpl, origins: GITHUB_RELEASE_ORIGINS, timeoutMs: 30000 });
        }
        bytes = await transport.readPinned({ ...pin, url: BASE_URL + pin.file });
      } else {
        bytes = readPinnedPluginFile(sourcePath, pin);
      }
      const files = parseRasters(bytes, id);
      directory(true);
      const staged = path.join(home, '.pack-' + randomUUID());
      try {
        fs.writeFileSync(staged, bytes, { mode: 0o600, flag: 'wx' });
        fs.renameSync(staged, path.join(home, pin.file));
      } finally {
        fs.rmSync(staged, { force: true });
      }
      installed.set(id, files);
      return status();
    });
  }

  function uninstall(id) {
    return serial(() => {
      const pin = pinFor(id);
      if (directory()) fs.rmSync(path.join(home, pin.file), { force: true });
      installed.delete(id);
      return status();
    });
  }

  function response(request) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
    const url = new URL(request.url);
    const match = url.protocol === SKIN_MATERIAL_SCHEME + ':' && url.host === 'materials' &&
      !url.username && !url.password && !url.hash && !url.search && ASSET_REQUEST.exec(url.pathname);
    const pin = match && pinFor(match[1]);
    const file = pin && match[2] === pin.sha256 && installed.get(pin.id)?.get(match[3]);
    if (!file) return new Response(null, { status: 404 });
    return new Response(file, {
      headers: {
        'content-type': 'image/webp',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff'
      }
    });
  }

  return Object.freeze({ status, install, uninstall, response });
}

module.exports = { SKIN_MATERIAL_SCHEME, createSkinMaterialPacks };
