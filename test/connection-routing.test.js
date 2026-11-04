'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { Config } = require('../src/config');

function connectionHandler(config, calls) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf("  handle('llm:test',");
  const end = source.indexOf("\n\n  handle('agents:list',", start);
  assert(start >= 0 && end > start, 'actual connection handler must be present');
  let handler;
  vm.runInNewContext(source.slice(start, end), {
    config, handle: (_name, fn) => { handler = fn; },
    llm: { testConnection: async request => { calls.push({ ...request }); return { ok: !!request.apiKey }; } }
  });
  return handler;
}

async function run() {
  const results = [];
  async function test(name, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-connection-routing-'));
    try {
      const config = new Config(dir), calls = [];
      config.set({ baseUrl: 'https://legacy.test/v1', apiKey: 'fixture-legacy-routing-key' });
      config.upsertProfile({ id: 'a', baseUrl: 'https://a.test/v1', apiKey: 'fixture-a-routing-key', model: 'a-model' });
      config.upsertProfile({ id: 'b', baseUrl: 'https://b.test/v1', apiKey: 'fixture-b-routing-key', model: 'b-model' });
      config.selectProfile('a');
      await fn(config, calls, connectionHandler(config, calls));
      results.push('PASS | ' + name);
    } catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  await test('连接检测按显式目标发送，保留全局默认且兼容无参数调用', async (config, calls, handler) => {
    await handler(null, { profileId: 'b' });
    await handler(null);
    assert.deepEqual(calls, [
      { baseUrl: 'https://b.test/v1', apiKey: 'fixture-b-routing-key', model: 'b-model' },
      { baseUrl: 'https://a.test/v1', apiKey: 'fixture-a-routing-key', model: 'a-model' }
    ]);
    assert.equal(config.view().activeProfileId, 'a');
  });
  await test('连接检测未知或非法显式目标拒绝，不请求默认连接', async (_config, calls, handler) => {
    for (const profileId of ['missing', '__new__', {}, 123]) {
      await assert.rejects(handler(null, { profileId }), error => error.code === 'PROFILE_NOT_FOUND');
    }
    assert.equal(calls.length, 0);
  });
  await test('无密钥目标检测不借用全局凭据，换地址后旧Key失效', async (config, calls, handler) => {
    config.upsertProfile({ id: 'empty', baseUrl: 'https://empty.test/v1' });
    assert.equal((await handler(null, { profileId: 'empty' })).ok, false);
    config.upsertProfile({ id: 'b', baseUrl: 'https://changed.test/v1', apiKey: '' });
    assert.equal((await handler(null, { profileId: 'b' })).ok, false);
    assert.deepEqual(calls, [
      { baseUrl: 'https://empty.test/v1', apiKey: '', model: '' },
      { baseUrl: 'https://changed.test/v1', apiKey: '', model: 'b-model' }
    ]);
    assert.equal(config.effective().apiKey, 'fixture-a-routing-key');
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => {
  console.log(results.join('\n'));
  if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1;
});
