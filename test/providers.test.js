'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Config } = require('../src/config');

const FIRST = { id: 'deepseek', name: 'DeepSeek fixture', baseUrl: 'https://deepseek.test/v1', apiKey: 'fixture-deepseek-private-key', model: 'fixture-chat' };
const SECOND = { id: 'aliyun', name: 'Aliyun fixture', baseUrl: 'https://aliyun.test/v1', apiKey: 'fixture-aliyun-private-key', model: 'fixture-coder' };
const ENV = ['OPENBOT_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'OPENBOT_API_BASE', 'GROK_API_BASE'];

async function run() {
  const results = [];
  const savedEnv = new Map(ENV.map(key => [key, process.env[key]]));
  const test = async (name, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-providers-'));
    ENV.forEach(key => { delete process.env[key]; });
    try { await fn(new Config(dir), dir); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const prepare = config => {
    assert(config.upsertProfile(FIRST).ok);
    assert(config.upsertProfile(SECOND).ok);
  };
  try {
    await test('命名API配置独立持久化，保存不隐式切换', (config, dir) => {
      assert(config.set({ apiKey: 'fixture-legacy-private-key', baseUrl: 'https://legacy.test/v1' }).ok);
      prepare(config);
      assert.strictEqual(config.view().activeProfileId, '');
      assert.strictEqual(config.effective().apiKey, 'fixture-legacy-private-key');
      assert.strictEqual(config.effective('deepseek').apiKey, FIRST.apiKey);
      assert.strictEqual(config.effective('aliyun').apiKey, SECOND.apiKey);
      assert.strictEqual(config.effective('deepseek').model, FIRST.model);
      assert.strictEqual(new Config(dir).effective('aliyun').baseUrl, SECOND.baseUrl);
      assert.strictEqual(fs.statSync(config.file).mode & 0o777, 0o600);
    });
    await test('选择配置跨重启保留，空选择显式恢复legacy', (config, dir) => {
      config.set({ apiKey: 'fixture-legacy-private-key', baseUrl: 'https://legacy.test/v1' }); prepare(config);
      assert(config.selectProfile('aliyun').ok);
      assert.strictEqual(config.effective().apiKey, SECOND.apiKey);
      assert.strictEqual(config.effective('').profileId, 'aliyun');
      assert.strictEqual(new Config(dir).view().activeProfileId, 'aliyun');
      assert(config.selectProfile('').ok);
      assert.strictEqual(config.effective().apiKey, 'fixture-legacy-private-key');
    });
    await test('view和保存/选择回执均不向renderer返回明文Key', config => {
      const first = config.upsertProfile(FIRST);
      const second = config.upsertProfile(SECOND);
      const selected = config.selectProfile('deepseek');
      for (const value of [first, second, selected, config.view()]) {
        const encoded = JSON.stringify(value);
        assert(!encoded.includes(FIRST.apiKey)); assert(!encoded.includes(SECOND.apiKey));
        assert(!Object.hasOwn(value, 'apiKey'));
      }
      assert.strictEqual(config.view().profiles.length, 2);
      assert(config.view().profiles.every(profile => profile.hasKey && profile.apiKeyMasked && !Object.hasOwn(profile, 'apiKey')));
    });
    await test('显式未知profile拒绝，不退回活动配置、legacy或env的Key', config => {
      process.env.OPENBOT_API_KEY = 'fixture-environment-private-key';
      config.set({ apiKey: 'fixture-legacy-private-key' }); prepare(config); config.selectProfile('deepseek');
      assert.throws(() => config.effective('unknown-profile'), error => error.code === 'PROFILE_NOT_FOUND');
      assert.throws(() => config.resolveConnection({ profileId: 'unknown-profile', baseUrl: SECOND.baseUrl, apiKey: 'fixture-explicit-key' }), error => error.code === 'PROFILE_NOT_FOUND');
      assert.strictEqual(config.selectProfile('unknown-profile').ok, false);
      assert.strictEqual(config.view().activeProfileId, 'deepseek');
    });
    await test('无Key命名配置不会借用legacy或env凭据', config => {
      process.env.OPENBOT_API_KEY = 'fixture-environment-private-key';
      config.set({ apiKey: 'fixture-legacy-private-key' });
      assert(config.upsertProfile({ id: 'empty', name: 'Empty', baseUrl: 'https://empty.test/v1', model: 'fixture-model' }).ok);
      assert(config.selectProfile('empty').ok);
      assert.strictEqual(config.effective().apiKey, '');
      assert.strictEqual(config.resolveConnection({ profileId: 'empty' }).apiKey, '');
      assert.strictEqual(config.view().hasKey, false);
    });
    await test('临时改域名、协议或端口且没有新Key时绝不发送旧Key', config => {
      prepare(config); config.selectProfile('deepseek');
      for (const baseUrl of ['https://other.test/v1', 'http://deepseek.test/v1', 'https://deepseek.test:8443/v1']) {
        assert.strictEqual(config.resolveConnection({ baseUrl }).apiKey, '');
        assert.strictEqual(config.resolveConnection({ baseUrl, apiKey: '' }).apiKey, '');
      }
      assert.strictEqual(config.effective().apiKey, FIRST.apiKey);
    });
    await test('同origin空Key复用已保存凭据，clearKey可显式禁用', config => {
      prepare(config); config.selectProfile('deepseek');
      assert.strictEqual(config.resolveConnection({ baseUrl: 'https://DEEPSEEK.test:443/other/v1', apiKey: '' }).apiKey, FIRST.apiKey);
      assert.strictEqual(config.resolveConnection({ apiKey: '' }).apiKey, FIRST.apiKey);
      assert.strictEqual(config.resolveConnection({ clearKey: true }).apiKey, '');
      assert.strictEqual(config.resolveConnection({ clearKey: true, apiKey: 'fixture-explicit-key' }).apiKey, '');
    });
    await test('显式profile选择其Key与模型，不受全局活动profile干扰', config => {
      prepare(config); config.selectProfile('deepseek');
      const selected = config.resolveConnection({ profileId: 'aliyun' });
      assert.strictEqual(selected.apiKey, SECOND.apiKey); assert.strictEqual(selected.baseUrl, SECOND.baseUrl);
      assert.strictEqual(selected.model, SECOND.model); assert.strictEqual(selected.profileId, 'aliyun');
      assert.strictEqual(config.view().activeProfileId, 'deepseek');
    });
    await test('临时显式Key只用于该次测试，解析不落盘或改变选择', (config, dir) => {
      prepare(config); config.selectProfile('deepseek');
      const diskBefore = fs.readFileSync(config.file, 'utf8');
      const resolved = config.resolveConnection({ profileId: 'aliyun', baseUrl: 'https://test-gateway.test/v1', apiKey: 'fixture-one-request-key', model: 'fixture-override-model' });
      assert.strictEqual(resolved.apiKey, 'fixture-one-request-key');
      assert.strictEqual(resolved.model, 'fixture-override-model');
      assert.strictEqual(fs.readFileSync(config.file, 'utf8'), diskBefore);
      assert.strictEqual(new Config(dir).effective().apiKey, FIRST.apiKey);
    });
    await test('同主机的不同profile仍严格使用各自Key，不按URL猜测另一配置', config => {
      config.upsertProfile(FIRST);
      config.upsertProfile({ ...SECOND, baseUrl: 'https://deepseek.test/another/v1' });
      assert.strictEqual(config.resolveConnection({ profileId: 'aliyun', apiKey: '' }).apiKey, SECOND.apiKey);
      assert.strictEqual(config.resolveConnection({ profileId: 'deepseek', baseUrl: 'https://deepseek.test/another/v1', apiKey: '' }).apiKey, FIRST.apiKey);
    });
    await test('命名配置更新同origin可留空Key，换origin会清除旧Key', config => {
      config.upsertProfile(FIRST);
      assert(config.upsertProfile({ id: 'deepseek', baseUrl: 'https://deepseek.test/new/v1', apiKey: '' }).ok);
      assert.strictEqual(config.effective('deepseek').apiKey, FIRST.apiKey);
      assert(config.upsertProfile({ id: 'deepseek', baseUrl: 'https://other.test/v1', apiKey: '' }).ok);
      assert.strictEqual(config.effective('deepseek').apiKey, '');
      assert(config.upsertProfile({ id: 'deepseek', apiKey: 'fixture-replacement-key' }).ok);
      assert.strictEqual(config.effective('deepseek').apiKey, 'fixture-replacement-key');
      assert(config.upsertProfile({ id: 'deepseek', clearKey: true }).ok);
      assert.strictEqual(config.effective('deepseek').apiKey, '');
    });
    await test('profile写盘失败时回滚Key、URL、模型、新增项和活动选择', config => {
      prepare(config); config.selectProfile('deepseek');
      fs.renameSync(config.file, config.file + '.saved');
      fs.mkdirSync(config.file); fs.writeFileSync(path.join(config.file, 'keep'), 'untouched');
      const changed = config.upsertProfile({ ...FIRST, baseUrl: 'https://changed.test/v1', apiKey: 'fixture-replacement-key', model: 'changed-model' });
      assert.strictEqual(changed.ok, false); assert.strictEqual(changed.code, 'CONFIG_WRITE_FAILED');
      assert.strictEqual(config.effective('deepseek').apiKey, FIRST.apiKey);
      assert.strictEqual(config.effective('deepseek').baseUrl, FIRST.baseUrl);
      assert.strictEqual(config.effective('deepseek').model, FIRST.model);
      assert.strictEqual(config.upsertProfile({ ...SECOND, id: 'third' }).ok, false);
      assert.strictEqual(config.view().profiles.length, 2);
      assert.strictEqual(config.selectProfile('aliyun').ok, false);
      assert.strictEqual(config.view().activeProfileId, 'deepseek');
      assert.strictEqual(fs.readFileSync(path.join(config.file, 'keep'), 'utf8'), 'untouched');
    });
    await test('旧set与环境变量保持兼容，独立命名profile不被旧设置覆盖', config => {
      process.env.OPENBOT_API_KEY = 'fixture-environment-private-key';
      process.env.OPENBOT_API_BASE = 'https://env.test/v1';
      assert.strictEqual(config.effective().source, 'env');
      config.upsertProfile(FIRST); config.selectProfile('deepseek');
      assert(config.set({ apiKey: 'fixture-new-legacy-key', baseUrl: 'https://legacy.test/v1', summaryModel: 'summary-fixture' }).ok);
      assert.strictEqual(config.effective().apiKey, FIRST.apiKey);
      config.selectProfile('');
      assert.strictEqual(config.effective().apiKey, 'fixture-new-legacy-key');
      assert(config.set({ apiKey: '', baseUrl: '' }).ok);
      assert.strictEqual(config.effective().apiKey, 'fixture-environment-private-key');
      assert.strictEqual(config.effective().baseUrl, 'https://env.test/v1');
      assert.strictEqual(config.view().summaryModel, 'summary-fixture');
    });
    await test('非法profile和危险URL拒绝，不改变已保存配置', config => {
      prepare(config); const before = JSON.stringify(config.view());
      for (const id of ['', '../bad', '__proto__', 'constructor', 'a'.repeat(65)]) {
        assert.strictEqual(config.upsertProfile({ ...FIRST, id }).ok, false);
      }
      for (const baseUrl of ['file:///tmp/config', 'https://user:password@deepseek.test/v1', 'https://deepseek.test/v1?token=fixture', 'https://deepseek.test/v1#key']) {
        assert.strictEqual(config.upsertProfile({ id: 'deepseek', baseUrl }).ok, false);
        assert.throws(() => config.resolveConnection({ profileId: 'deepseek', baseUrl }), error => error.code === 'INVALID_BASE_URL');
      }
      assert.strictEqual(JSON.stringify(config.view()), before);
    });
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  return results;
}

module.exports = { run };
