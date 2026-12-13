'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MAX_DATA_BYTES } = require('./desktop-plugin-contract');
const { createPluginAssetTransport } = require('./plugin-asset-transport');

function scopedError(error) {
  const codes = {
    PLUGIN_ASSET_DOWNLOAD: 'DESKTOP_PLUGIN_DOWNLOAD',
    PLUGIN_ASSET_TIMEOUT: 'DESKTOP_PLUGIN_TIMEOUT',
    PLUGIN_ASSET_INTEGRITY: 'DESKTOP_PLUGIN_INTEGRITY',
  };
  const code = codes[error?.code];
  return code ? Object.assign(new Error(error.message, { cause: error }), { code }) : error;
}

function createDesktopPluginDownloads(options = {}) {
  let transport;
  try { transport = createPluginAssetTransport(options); }
  catch (error) { throw scopedError(error); }

  return Object.freeze({
    async catalog(url, { signal } = {}) {
      try {
        const bytes = await transport.readBounded(url, { maximum: MAX_DATA_BYTES, signal });
        return JSON.parse(bytes.toString('utf8'));
      } catch (error) { throw scopedError(error); }
    },

    async artifact(release, directory, { signal } = {}) {
      let bytes;
      try { bytes = await transport.readPinned(release.artifact, { signal }); }
      catch (error) { throw scopedError(error); }
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 ||
          stat.uid !== process.getuid() || fs.realpathSync(directory) !== directory) {
        throw Object.assign(new Error('Download scratch must be a private physical directory'), { code: 'DESKTOP_PLUGIN_DOWNLOAD' });
      }
      const file = path.join(directory, '.plugin-download-' + crypto.randomUUID() + '.tgz');
      fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      return {
        file,
        remove() {
          try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        },
      };
    },
  });
}

module.exports = { createDesktopPluginDownloads };
