'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_RELEASE_BYTES = 32 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const readError = (message, code = 'PLUGIN_ASSET_DOWNLOAD') => Object.assign(new Error(message), { code });

function readPinnedPluginFile(sourcePath, { bytes, sha256 } = {}) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) ||
      !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_RELEASE_BYTES || !HASH.test(sha256)) {
    throw readError('Invalid plugin release file selection');
  }
  let fd;
  try {
    fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes) {
      throw readError('Plugin release file size or type differs', 'PLUGIN_ASSET_INTEGRITY');
    }
    // Read at most the pin plus one byte even if the file grows after fstat.
    const buffer = Buffer.alloc(bytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    const data = buffer.subarray(0, length);
    if (length !== bytes || crypto.createHash('sha256').update(data).digest('hex') !== sha256) {
      throw readError('Plugin release file digest differs', 'PLUGIN_ASSET_INTEGRITY');
    }
    return data;
  } catch (error) {
    if (error.code?.startsWith('PLUGIN_ASSET_')) throw error;
    throw readError('Plugin release file could not be read');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { readPinnedPluginFile };
