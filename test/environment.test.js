'use strict';
const assert = require('assert');
const { desktopEnvironment } = require('../src/environment');
const { fetchNetwork } = require('../src/network');
async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };
  const proxyOutput = '  HTTPSEnable : 1\n HTTPSProxy : 127.0.0.1\n HTTPSPort : 7897\n HTTPEnable : 1\n HTTPProxy : 127.0.0.1\n HTTPPort : 7897\n';
  await check('Finder environment discovers user-local CLI directories', () => {
    const env = desktopEnvironment({ PATH: '/usr/bin' }, { home: '/tmp/person', platform: 'darwin', proxyOutput: '' });
    assert(env.PATH.includes('/tmp/person/.local/bin')); assert(env.PATH.includes('/usr/bin'));
    assert(env.PATH.includes('/tmp/person/.kimi-code/bin')); assert(env.PATH.includes('/tmp/person/.opencode/bin'));
  });
  await check('CLI environment adopts enabled system proxy without global config writes', () => {
    const input = { PATH: '/usr/bin' };
    const env = desktopEnvironment(input, { platform: 'darwin', proxyOutput });
    assert.strictEqual(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert(env.NO_PROXY.includes('127.0.0.1')); assert.strictEqual(input.HTTPS_PROXY, undefined);
  });
  await check('Explicit proxy and bypass environment remains authoritative', () => {
    const env = desktopEnvironment({ HTTPS_PROXY: 'http://custom:1234', NO_PROXY: 'private.example' }, { platform: 'darwin', proxyOutput });
    assert.strictEqual(env.HTTPS_PROXY, 'http://custom:1234'); assert.strictEqual(env.NO_PROXY, 'private.example');
  });
  await check('Disabled system proxy does not change network routing', () => {
    const env = desktopEnvironment({}, { platform: 'darwin', proxyOutput: proxyOutput.replaceAll('Enable : 1', 'Enable : 0') });
    assert.strictEqual(env.HTTPS_PROXY, undefined);
  });
  await check('Network wrapper rejects local files and URL credentials', async () => {
    await assert.rejects(() => fetchNetwork('file:///etc/hosts'));
    await assert.rejects(() => fetchNetwork('https://name:secret@example.com'));
  });
  await check('Node network tests preserve injectable fetch and omit browser cookies', async () => {
    const original = global.fetch;
    try {
      global.fetch = async (url, init) => ({ url, init });
      const response = await fetchNetwork('https://example.com', { method: 'GET' });
      assert.strictEqual(response.init.credentials, 'omit');
    } finally { global.fetch = original; }
  });
  return results;
}
module.exports = { run };
