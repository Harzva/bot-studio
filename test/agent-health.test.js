'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AgentHealth } = require('../src/agent-health');

const READY = { ok: true, modelReady: true, harnessReady: true };
const IDENTITY = { harness: 'pi', engineVersion: '1.3.0', adapterVersion: 'openbot-pi-1', providerId: 'provider-1',
  baseUrl: 'https://user:password@example.test/v1?api_key=endpoint-secret#private',
  model: 'vision-model', apiKey: 'test-private-api-key-123456' };
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function run() {
  const results = [];
  async function check(name, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-'));
    try { await fn(dir); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  await check('健康：未知状态只读，不在启动或inspect时自动调用模型', async (dir) => {
    const health = new AgentHealth(dir);
    assert.equal(health.inspect(IDENTITY).status, 'unknown');
    assert(!fs.existsSync(health.file));
    assert.equal(new AgentHealth(dir).inspect(IDENTITY).status, 'unknown');
  });

  await check('健康：模型与harness必须在同一次显式测试均通过', async (dir) => {
    const health = new AgentHealth(dir);
    for (const result of [{ ok: true }, { ok: true, modelReady: true }, { ok: true, harnessReady: true },
      { ...READY, ok: false }, { ...READY, modelReady: 'true' }]) {
      assert.equal((await health.check(IDENTITY, async () => result)).status, 'unavailable');
    }
    const receipt = await health.check(IDENTITY, async () => READY);
    assert.equal(receipt.status, 'healthy');
    assert.equal(health.inspect(IDENTITY).status, 'healthy');
  });

  await check('健康：指纹随模型、Key、端点、provider、框架与Adapter版本变更失效', async (dir) => {
    const health = new AgentHealth(dir);
    const original = await health.check(IDENTITY, async () => READY);
    const reordered = Object.fromEntries(Object.entries(IDENTITY).reverse());
    assert.equal(health.inspect(reordered).fingerprint, original.fingerprint);
    for (const field of Object.keys(IDENTITY)) {
      const changed = health.inspect({ ...IDENTITY, [field]: IDENTITY[field] + '-changed' });
      assert.equal(changed.status, 'unknown', field);
      assert.notEqual(changed.fingerprint, original.fingerprint, field);
    }
  });

  await check('健康：重启保留收据，TTL过期或时钟回退均需重测', async (dir) => {
    let now = 10000;
    const options = { ttlMs: 1000, now: () => now };
    const health = new AgentHealth(dir, options);
    await health.check(IDENTITY, async () => READY);
    assert.equal(new AgentHealth(dir, options).inspect(IDENTITY).status, 'healthy');
    now = 11000;
    assert.equal(health.inspect(IDENTITY).status, 'stale');
    assert.equal(new AgentHealth(dir, options).inspect(IDENTITY).status, 'stale');
    now = 9999;
    assert.equal(health.inspect(IDENTITY).status, 'stale');
  });

  await check('健康：失败覆盖旧健康，异常向调用方传播且public与磁盘均脱敏', async (dir) => {
    const health = new AgentHealth(dir);
    await health.check(IDENTITY, async () => READY);
    const error = new Error('拒绝 ' + IDENTITY.apiKey + ' Bearer bearer-secret-123; token=other-token ' +
      'https://account:pass@example.test/v1?credential=query-secret#frag ' +
      '"prompt":"private nonce prompt"');
    error.code = 'API_ERROR';
    let caught;
    try { await health.check(IDENTITY, async () => { throw error; }); }
    catch (failure) { caught = failure; }
    assert(caught); assert.equal(caught.code, 'API_ERROR'); assert.equal(caught.receipt.status, 'unavailable');
    assert.equal(health.inspect(IDENTITY).status, 'unavailable');
    const publicText = JSON.stringify({ message: caught.message, receipt: caught.receipt, inspected: health.inspect(IDENTITY) });
    const disk = fs.readdirSync(dir).map((file) => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
    for (const secret of [IDENTITY.apiKey, 'bearer-secret-123', 'other-token', 'query-secret', 'account:pass', 'private nonce prompt', 'endpoint-secret']) {
      assert(!publicText.includes(secret), 'public leaked ' + secret);
      assert(!disk.includes(secret), 'disk leaked ' + secret);
    }
    assert(disk.includes('https://example.test/v1'));
    assert.equal(new AgentHealth(dir).inspect(IDENTITY).status, 'unavailable');
  });

  await check('健康：只保存固定收据字段，原始响应、提示与身份不落盘且权限0600', async (dir) => {
    const health = new AgentHealth(dir);
    await health.check({ ...IDENTITY, prompt: 'identity-private-prompt' }, async () => ({ ...READY,
      text: 'raw-model-answer', prompt: 'private-probe-prompt', apiKey: IDENTITY.apiKey }));
    const disk = fs.readFileSync(health.file, 'utf8');
    for (const value of [...Object.values(IDENTITY).filter((item) => item.length > 3), 'identity-private-prompt', 'private-probe-prompt', 'raw-model-answer']) {
      assert(!disk.includes(value), value);
    }
    assert.equal(fs.statSync(health.file).mode & 0o777, 0o600);
    assert(!fs.readdirSync(dir).some((file) => file.endsWith('.tmp')));
    const receipt = Object.values(JSON.parse(disk).receipts)[0];
    assert.deepEqual(Object.keys(receipt).sort(), ['checkedAt', 'expiresAt', 'reason', 'status']);
  });

  await check('健康：检查中状态可见，取消不合作probe及时退出且迟到结果不写健康', async (dir) => {
    const health = new AgentHealth(dir);
    const pending = defer(), started = defer(), controller = new AbortController();
    let probeSignal;
    const checking = health.check(IDENTITY, async ({ signal }) => { probeSignal = signal; started.resolve(); return pending.promise; }, { signal: controller.signal });
    assert.equal(health.inspect(IDENTITY).status, 'checking');
    await started.promise;
    controller.abort();
    await assert.rejects(checking, { code: 'ABORTED' });
    assert(probeSignal.aborted);
    assert.equal(health.inspect(IDENTITY).status, 'unknown');
    pending.resolve(READY);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(health.inspect(IDENTITY).status, 'unknown');
    assert(!fs.existsSync(health.file));
  });

  await check('健康：检查开始前取消不发出probe，取消重测不改写此前有效收据', async (dir) => {
    const health = new AgentHealth(dir);
    const previous = await health.check(IDENTITY, async () => READY);
    const controller = new AbortController();
    let calls = 0;
    const checking = health.check(IDENTITY, async () => { calls++; return READY; }, { signal: controller.signal });
    controller.abort();
    await assert.rejects(checking, { code: 'ABORTED' });
    assert.equal(calls, 0);
    assert.deepEqual(health.inspect(IDENTITY), previous);
    await assert.rejects(health.check(IDENTITY, async () => { calls++; return READY; }, { signal: controller.signal }), { code: 'ABORTED' });
    assert.equal(calls, 0);
  });

  await check('健康：并发不同指纹独立，同指纹共享一次probe且旁观者取消不影响它', async (dir) => {
    const health = new AgentHealth(dir);
    const one = defer(), two = defer();
    let count = 0;
    const first = health.check(IDENTITY, async () => { count++; return one.promise; });
    const duplicate = health.check(IDENTITY, async () => { throw new Error('同信号重复probe'); });
    assert.strictEqual(duplicate, first);
    const otherIdentity = { ...IDENTITY, model: 'other-model' };
    const second = health.check(otherIdentity, async () => two.promise);
    const observer = new AbortController();
    const joined = health.check(IDENTITY, async () => { throw new Error('重复发出probe'); }, { signal: observer.signal });
    observer.abort();
    await assert.rejects(joined, { code: 'ABORTED' });
    two.resolve({ ...READY, harnessReady: false });
    assert.equal((await second).status, 'unavailable');
    assert.equal(health.inspect(IDENTITY).status, 'checking');
    one.resolve(READY);
    assert.equal((await first).status, 'healthy');
    assert.equal(health.inspect(otherIdentity).status, 'unavailable');
    assert.equal(count, 1);
  });

  await check('健康：同指纹的不同AbortSignal相互隔离，取消一个不终止另一个', async (dir) => {
    const health = new AgentHealth(dir);
    const pendingOne = defer(), pendingTwo = defer(), startedOne = defer(), startedTwo = defer();
    const one = new AbortController(), two = new AbortController();
    let secondSignal;
    const first = health.check(IDENTITY, async ({ signal }) => { startedOne.resolve(); return pendingOne.promise; }, { signal: one.signal });
    const second = health.check(IDENTITY, async ({ signal }) => { secondSignal = signal; startedTwo.resolve(); return pendingTwo.promise; }, { signal: two.signal });
    await Promise.all([startedOne.promise, startedTwo.promise]);
    one.abort();
    await assert.rejects(first, { code: 'ABORTED' });
    assert(!secondSignal.aborted);
    assert.equal(health.inspect(IDENTITY).status, 'checking');
    pendingTwo.resolve(READY);
    assert.equal((await second).status, 'healthy');
    pendingOne.resolve({ ...READY, modelReady: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(health.inspect(IDENTITY).status, 'healthy');
  });

  await check('健康：收据只保留安全token计数用于额度核算', async (dir) => {
    const health = new AgentHealth(dir);
    const receipt = await health.check(IDENTITY, async () => ({ ...READY, usage: {
      prompt_tokens: 12, completion_tokens: 8, total_tokens: 20,
      apiKey: IDENTITY.apiKey, text: 'private usage payload', cost: 99, nested: { token: 'usage-secret' }
    } }));
    assert.deepEqual(receipt.usage, { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 });
    assert.deepEqual(new AgentHealth(dir).inspect(IDENTITY).usage, receipt.usage);
    const disk = fs.readFileSync(health.file, 'utf8');
    for (const secret of [IDENTITY.apiKey, 'private usage payload', 'usage-secret']) assert(!disk.includes(secret));
    const failed = await health.check(IDENTITY, async () => ({ ok: false, usage: {
      prompt_tokens: -1, completion_tokens: Infinity, total_tokens: NaN
    } }));
    assert.deepEqual(failed.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  });

  await check('健康：测试中修改配置对象仍按原始身份脱敏和归档', async (dir) => {
    const health = new AgentHealth(dir);
    const mutable = { ...IDENTITY }, pending = defer();
    const checking = health.check(mutable, async () => pending.promise);
    mutable.apiKey = 'new-key'; mutable.model = 'changed-model';
    pending.reject(new Error(IDENTITY.apiKey));
    await assert.rejects(checking, (error) => !error.message.includes(IDENTITY.apiKey));
    assert.equal(health.inspect(IDENTITY).status, 'unavailable');
    assert.equal(health.inspect(mutable).status, 'unknown');
    assert(!fs.readFileSync(health.file, 'utf8').includes(IDENTITY.apiKey));
  });

  return results;
}

module.exports = { run };
