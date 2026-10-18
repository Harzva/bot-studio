'use strict';

// The desktop uses Chromium networking so OS proxy/PAC settings apply. Unit
// tests and headless Node consumers keep the standard injectable global fetch.
function fetchNetwork(input, init) {
  const url = new URL(String(input));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return Promise.reject(new Error('网络地址必须为不含账号信息的 HTTP(S) URL'));
  }
  const options = { ...init, credentials: 'omit' };
  if (process.versions.electron) return require('electron').net.fetch(input, options);
  return globalThis.fetch(input, options);
}

module.exports = { fetchNetwork };
