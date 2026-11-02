'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { managerFixture } = require('./screen-driver.test');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-host-'));
    try { await fn(dir); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const driverFixture = () => {
    const fixture = managerFixture();
    return { ...fixture, driver: new BrowserScreenDriver({ manager: fixture.manager }) };
  };
  await check('执行Host：首次创建私有身份，重启沿用同一ID', dir => {
    const first = new LocalExecutionHost({ dir });
    const identity = first.describe();
    assert(identity.available);
    assert(/^local_[0-9a-f-]{36}$/i.test(identity.id));
    assert.equal(identity.platform, process.platform);
    assert.equal(identity.arch, process.arch);
    assert.equal(identity.nativeDesktop, false);
    assert.equal(identity.remote, false);
    assert.equal(fs.statSync(first.file).mode & 0o777, 0o600);
    assert.equal(new LocalExecutionHost({ dir }).describe().id, identity.id);
  });
  await check('执行Host：能力按实际适配入口声明，未接通的能力不可调度', dir => {
    const host = new LocalExecutionHost({ dir, runAgentTask: () => 'ok' });
    assert.deepEqual(host.describe().capabilities, ['agent-tools']);
    assert.throws(() => host.requireCapability('native-agent'), { code: 'HOST_CAPABILITY_UNAVAILABLE' });
    assert.throws(() => host.requireCapability('browser-screen'), { code: 'HOST_CAPABILITY_UNAVAILABLE' });
    assert.throws(() => host.requireCapability('remote-desktop'), { code: 'HOST_CAPABILITY_UNAVAILABLE' });
  });
  await check('执行Host：绑定同一Browser Driver，描述不虚构模型或登录健康', dir => {
    const { driver } = driverFixture();
    const host = new LocalExecutionHost({ dir, screenDriver: driver, runAgentTask: () => {}, runNativeTask: () => {} });
    const description = host.describe();
    assert.deepEqual(description.capabilities, ['agent-tools', 'native-agent', 'browser-screen']);
    assert.strictEqual(host.screenDriver(), driver);
    assert.equal(driver.describe().hostId, description.id);
    assert.equal(description.screenDriver.id, 'chromium-browser');
    assert.equal(description.health, undefined);
  });
  await check('执行Host：未知目标在任何runner或屏幕调用之前拒绝，不回退本机', dir => {
    let calls = 0;
    const { driver, calls: screenCalls } = driverFixture();
    const host = new LocalExecutionHost({ dir, screenDriver: driver, runAgentTask: () => calls++, runNativeTask: () => calls++ });
    assert.throws(() => host.runAgentTask({}, 'pi', { hostId: 'cloud_unknown' }), { code: 'UNKNOWN_EXECUTION_HOST' });
    assert.throws(() => host.runNativeTask({}, { hostId: '' }), { code: 'UNKNOWN_EXECUTION_HOST' });
    assert.throws(() => host.screenDriver({ screenDriverId: 'native-mac' }), { code: 'UNKNOWN_SCREEN_DRIVER' });
    assert.throws(() => host.requireCapability('browser-screen', { host: 'typo' }), { code: 'BAD_EXECUTION_TARGET' });
    assert.equal(calls, 0);
    assert.equal(screenCalls.length, 0);
  });
  await check('执行Host：options中的未知主机字段也不能被忽略后执行', dir => {
    let calls = 0;
    const host = new LocalExecutionHost({ dir, runAgentTask: () => calls++, runNativeTask: () => calls++ });
    assert.throws(() => host.runAgentTask({ hostId: 'remote' }, 'pi'), { code: 'UNKNOWN_EXECUTION_HOST' });
    assert.throws(() => host.runNativeTask({ screenDriverId: 'other' }), { code: 'UNKNOWN_SCREEN_DRIVER' });
    assert.equal(calls, 0);
  });
  await check('执行Host：Agent选项、框架及返回对象原样透传，无额外循环', async dir => {
    const ctrl = new AbortController();
    const options = { signal: ctrl.signal, context: { botId: 'alpha', taskId: 'action_one' }, allowedTools: ['screen_capture'] };
    const output = { text: 'done', stop: 'task-complete' };
    let calls = 0;
    const host = new LocalExecutionHost({ dir, runAgentTask: (input, engine) => { calls++; assert.strictEqual(input, options); assert.equal(engine, 'legacy'); return Promise.resolve(output); } });
    assert.strictEqual(await host.runAgentTask(options, 'legacy', { hostId: host.describe().id }), output);
    assert.equal(calls, 1);
  });
  await check('执行Host：CLI和持久会话由同一注入入口分流，不新建会话管理', async dir => {
    const first = { sessionKey: 'chat:alpha', prompt: 'one' };
    const second = { prompt: 'task', transport: 'cli' };
    const inputs = [];
    const host = new LocalExecutionHost({ dir, runNativeTask: options => { inputs.push(options); return options.sessionKey ? 'runtime' : 'cli'; } });
    assert.equal(await host.runNativeTask(first), 'runtime');
    assert.equal(await host.runNativeTask(second), 'cli');
    assert.strictEqual(inputs[0], first);
    assert.strictEqual(inputs[1], second);
  });
  await check('执行Host：执行器错误与取消保留原始错误，只调用一次', async dir => {
    const ctrl = new AbortController(); ctrl.abort();
    const options = { signal: ctrl.signal };
    const error = Object.assign(new Error('stopped'), { code: 'ABORTED' });
    let calls = 0;
    const host = new LocalExecutionHost({ dir, runNativeTask: input => { calls++; assert.strictEqual(input, options); return Promise.reject(error); } });
    await assert.rejects(host.runNativeTask(options), value => value === error);
    assert.equal(calls, 1);
  });
  await check('执行Host：损坏身份不覆盖旧文件或从备份悄悄恢复', dir => {
    const file = path.join(dir, 'execution-host.json');
    fs.writeFileSync(file, '{broken');
    fs.writeFileSync(file + '.bak', JSON.stringify({ version: 1, id: 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683', createdAt: 1 }));
    let calls = 0;
    const host = new LocalExecutionHost({ dir, runAgentTask: () => calls++ });
    assert.equal(host.describe().available, false);
    assert.equal(host.describe().id, null);
    assert(host.describe().warning);
    assert.throws(() => host.runAgentTask({}, 'pi'), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
    assert.equal(calls, 0);
  });
  await check('执行Host：仅剩备份或corrupt记录时不新建身份', dir => {
    const file = path.join(dir, 'execution-host.json');
    fs.writeFileSync(file + '.bak', '{}');
    assert.equal(new LocalExecutionHost({ dir }).describe().id, null);
    assert(!fs.existsSync(file));
    fs.unlinkSync(file + '.bak');
    fs.writeFileSync(file + '.corrupt-123', '{}');
    assert.equal(new LocalExecutionHost({ dir }).describe().available, false);
    assert(!fs.existsSync(file));
  });
  await check('执行Host：已有任务身份但主文件丢失时，重启不新建身份或重授执行', dir => {
    const original = new LocalExecutionHost({ dir });
    const originalId = original.describe().id;
    fs.unlinkSync(original.file);
    const { driver, calls: screenCalls } = driverFixture();
    let runnerCalls = 0;
    const restarted = new LocalExecutionHost({ dir, existingHostIds: [originalId], screenDriver: driver,
      runAgentTask: () => runnerCalls++ });
    assert.equal(restarted.describe().available, false);
    assert.equal(restarted.describe().id, null);
    assert(restarted.describe().warning);
    assert(!fs.existsSync(original.file));
    assert.throws(() => restarted.runAgentTask({}, 'pi'), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert.throws(() => driver.capture('alpha', { actor: 'agent' }), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert(driver.control('alpha', 'takeover').ok);
    assert.equal(runnerCalls, 0);
    assert.equal(screenCalls.length, 1);
  });
  await check('执行Host：有效身份与既有任务不一致时不改绑，一致的记录允许重启', dir => {
    const original = new LocalExecutionHost({ dir });
    const id = original.describe().id;
    const bytes = fs.readFileSync(original.file);
    const { driver } = driverFixture();
    const wrongId = 'local_0033970b-f7d1-4eb0-ae81-f3a7aeec93fa';
    const mismatched = new LocalExecutionHost({ dir, screenDriver: driver, existingHostIds: [id, wrongId] });
    assert.equal(mismatched.describe().available, false);
    assert.equal(mismatched.describe().id, null);
    assert(mismatched.describe().warning);
    assert.equal(driver.describe().hostId, null);
    assert.throws(() => mismatched.screenDriver(), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert(driver.control('alpha', 'takeover').ok);
    assert.deepEqual(fs.readFileSync(original.file), bytes);
    const consistent = new LocalExecutionHost({ dir, existingHostIds: [id, id] });
    assert.equal(consistent.describe().available, true);
    assert.equal(consistent.describe().id, id);
  });
  await check('执行Host：身份文件被删除后，既有Driver也拒绝新自动操作', dir => {
    const { driver, calls } = driverFixture();
    const host = new LocalExecutionHost({ dir, screenDriver: driver });
    driver.capture('alpha', { actor: 'agent' });
    fs.unlinkSync(host.file);
    assert.throws(() => driver.act('alpha', { type: 'click' }, { actor: 'agent' }), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert.throws(() => host.screenDriver(), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert.equal(host.describe().available, false);
    assert(driver.control('alpha', 'takeover', { create: true }).ok);
    assert(driver.capture('alpha', { actor: 'human' }).ok);
    assert.equal(calls.filter(call => call.name === 'act').length, 0);
  });
  await check('执行Host：有效文件被更换也锁定原实例，不改绑运行中的Driver', dir => {
    const { driver } = driverFixture();
    const host = new LocalExecutionHost({ dir, screenDriver: driver });
    const previousId = host.describe().id;
    fs.writeFileSync(host.file, JSON.stringify({ version: 1, id: 'local_0033970b-f7d1-4eb0-ae81-f3a7aeec93fa', createdAt: 2 }));
    assert.throws(() => host.requireCapability('browser-screen'), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert.equal(host.describe().id, null);
    assert.equal(driver.describe().hostId, previousId);
  });
  await check('执行Host：身份符号链接不能被当成本机身份文件', dir => {
    const target = path.join(dir, 'other.json');
    fs.writeFileSync(target, JSON.stringify({ version: 1, id: 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683', createdAt: 1 }));
    fs.symlinkSync(target, path.join(dir, 'execution-host.json'));
    const host = new LocalExecutionHost({ dir });
    assert.equal(host.describe().available, false);
    assert(fs.lstatSync(path.join(dir, 'execution-host.json')).isSymbolicLink());
  });
  return results;
}

module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; });
