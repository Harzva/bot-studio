'use strict';

const assert = require('assert');
const { BrowserScreenDriver, DRIVER_ID } = require('../src/screen-driver');
const ID = 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683';
const OTHER = 'local_0033970b-f7d1-4eb0-ae81-f3a7aeec93fa';

function managerFixture(overrides = {}) {
  const calls = [];
  const manager = {};
  for (const name of ['list', 'status', 'navigate', 'capture', 'act', 'control', 'waitForAgent', 'checkCondition', 'close', 'show', 'shots', 'shotsDir', 'closeAll']) {
    manager[name] = (...args) => {
      calls.push({ name, args });
      if (name === 'list') return [{ botId: 'alpha', generation: 7 }];
      if (name === 'shots') return [{ name: 'one.png', bytes: 42 }];
      if (name === 'shotsDir') return '/fixture/alpha/screens';
      if (name === 'closeAll') return undefined;
      return { ok: true, botId: args[0], generation: 7 };
    };
  }
  return { manager: Object.assign(manager, overrides), calls };
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  };
  await check('屏幕Driver：只声明浏览器能力，不宣称原生或远程桌面', () => {
    const { manager } = managerFixture();
    const driver = new BrowserScreenDriver({ manager });
    const description = driver.describe();
    assert.equal(description.id, DRIVER_ID);
    assert.equal(description.kind, 'browser');
    assert.equal(description.hostId, null);
    assert.equal(description.nativeDesktop, false);
    assert.equal(description.remote, false);
    description.capabilities.push('invented');
    assert(!driver.describe().capabilities.includes('invented'));
  });
  await check('屏幕Driver：同一身份可幂等绑定，禁止换主机或替换身份检查', () => {
    const { manager } = managerFixture();
    const driver = new BrowserScreenDriver({ manager });
    const guard = () => {};
    assert.strictEqual(driver.bindHost(ID, { assertAvailable: guard }), driver);
    driver.bindHost(ID);
    driver.bindHost(ID, { assertAvailable: guard });
    assert.throws(() => driver.bindHost(OTHER), { code: 'SCREEN_DRIVER_ALREADY_BOUND' });
    assert.throws(() => driver.bindHost(ID, { assertAvailable: () => {} }), { code: 'SCREEN_DRIVER_ALREADY_BOUND' });
    assert.equal(driver.describe().hostId, ID);
  });
  await check('屏幕Driver：未绑定身份不能自动输入、观察或导航，人工接管仍可用', () => {
    const { manager, calls } = managerFixture();
    const driver = new BrowserScreenDriver({ manager });
    for (const invoke of [
      () => driver.navigate('alpha', 'https://example.test', { actor: 'agent' }),
      () => driver.capture('alpha', { actor: 'agent' }),
      () => driver.act('alpha', { type: 'click' }, { actor: 'agent' }),
      () => driver.checkCondition('alpha', { kind: 'text-includes', text: 'done' }, { actor: 'agent' }),
      () => driver.waitForAgent('alpha', {})
    ]) assert.throws(invoke, { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert.equal(calls.length, 0);
    assert(driver.control('alpha', 'takeover', { create: true }).ok);
    assert(driver.capture('alpha', { actor: 'human' }).ok);
    assert.equal(calls.length, 2);
  });
  await check('屏幕Driver：直接调用也拒绝未知host或driver选项，不静默回退', () => {
    const { manager, calls } = managerFixture();
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    assert.throws(() => driver.navigate('alpha', 'https://example.test', { actor: 'agent', hostId: OTHER }), { code: 'UNKNOWN_EXECUTION_HOST' });
    assert.throws(() => driver.act('alpha', { type: 'click' }, { actor: 'agent', screenDriverId: 'remote' }), { code: 'UNKNOWN_SCREEN_DRIVER' });
    assert.throws(() => driver.control('alpha', 'takeover', { hostId: OTHER }), { code: 'UNKNOWN_EXECUTION_HOST' });
    assert.equal(calls.length, 0);
  });
  await check('屏幕Driver：预留回调与原生发送保持同一同步调用栈，选项对象原样透传', () => {
    const order = [];
    const actionState = {};
    const ctrl = new AbortController();
    const action = { type: 'click', x: 10, y: 20, clickCount: 2 };
    const options = { actor: 'agent', signal: ctrl.signal, generation: 8, inputRevision: 4, actionState,
      beforeDispatch: value => { assert.strictEqual(value, action); order.push('reserve'); actionState.reserved = true; } };
    const { manager } = managerFixture({ act(botId, value, opts) {
      assert.equal(botId, 'alpha');
      assert.strictEqual(value, action);
      assert.strictEqual(opts, options);
      opts.beforeDispatch(value);
      assert(actionState.reserved);
      order.push('native');
      return { ok: true, actionApplied: true, generation: opts.generation, inputRevision: 5 };
    } });
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    const receipt = driver.act('alpha', action, options);
    order.push('returned');
    assert.deepEqual(order, ['reserve', 'native', 'returned']);
    assert.deepEqual(receipt, { ok: true, actionApplied: true, generation: 8, inputRevision: 5, hostId: ID, screenDriverId: DRIVER_ID });
  });
  await check('屏幕Driver：异步回执保留失败、副作用与观察字段，不重试', async () => {
    let calls = 0;
    const raw = { ok: false, code: 'SCREEN_NEEDS_OBSERVATION', actionApplied: true, requiresObservation: true, inputRevision: 9 };
    const { manager } = managerFixture({ act() { calls++; return Promise.resolve(raw); } });
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    const receipt = await driver.act('alpha', { type: 'click' }, { actor: 'agent' });
    assert.equal(calls, 1);
    assert.equal(receipt.code, raw.code);
    assert.equal(receipt.actionApplied, true);
    assert.equal(receipt.requiresObservation, true);
    assert.equal(receipt.inputRevision, 9);
    assert.equal(raw.hostId, undefined);
  });
  await check('屏幕Driver：取消与依赖错误不被吞掉或静默重跑', async () => {
    const ctrl = new AbortController(); ctrl.abort();
    const options = { actor: 'agent', signal: ctrl.signal, generation: 3 };
    const original = Object.assign(new Error('canceled'), { code: 'ABORTED' });
    let calls = 0;
    const { manager } = managerFixture({ capture(_id, opts) { calls++; assert.strictEqual(opts, options); return Promise.reject(original); } });
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    await assert.rejects(driver.capture('alpha', options), error => error === original);
    assert.equal(calls, 1);
  });
  await check('屏幕Driver：观察、条件和交还等待原样透传各自选项与条件', async () => {
    const { manager, calls } = managerFixture();
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    const ctrl = new AbortController();
    const options = { actor: 'agent', signal: ctrl.signal, generation: 11, inputRevision: 2 };
    const condition = { kind: 'attribute-equals', selector: '#done', attribute: 'data-done', expected: 'yes' };
    await driver.capture('alpha', options);
    await driver.checkCondition('alpha', condition, options);
    await driver.waitForAgent('alpha', options);
    assert.strictEqual(calls[0].args[1], options);
    assert.strictEqual(calls[1].args[1], condition);
    assert.strictEqual(calls[1].args[2], options);
    assert.strictEqual(calls[2].args[1], options);
  });
  await check('屏幕Driver：接管、窗口与清理仍只调用原manager，不持有第二套会话', () => {
    const { manager, calls } = managerFixture();
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    const options = { create: true };
    driver.control('alpha', 'takeover', options);
    driver.show('alpha', true);
    driver.close('alpha');
    driver.closeAll();
    assert.deepEqual(calls.map(call => call.name), ['control', 'show', 'close', 'closeAll']);
    assert.strictEqual(calls[0].args[2], options);
    assert.equal(driver.sessions, undefined);
  });
  await check('屏幕Driver：状态追加主机与后端标识，不修改manager记录', () => {
    const original = { ok: true, botId: 'alpha', screenId: 'screen_alpha', generation: 4, owner: 'human' };
    const { manager } = managerFixture({ status: () => original, list: () => [original] });
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    assert.equal(driver.status('alpha').hostId, ID);
    assert.equal(driver.list()[0].screenDriverId, DRIVER_ID);
    assert.equal(driver.list()[0].owner, 'human');
    assert.equal(original.hostId, undefined);
    assert.equal(original.screenDriverId, undefined);
  });
  await check('屏幕Driver：身份撤销后阻止新自动调用，人工接管与只读状态不受阻', () => {
    const { manager, calls } = managerFixture();
    const driver = new BrowserScreenDriver({ manager });
    let valid = true;
    driver.bindHost(ID, { assertAvailable: () => { if (!valid) throw Object.assign(new Error('identity unavailable'), { code: 'HOST_IDENTITY_UNAVAILABLE' }); } });
    driver.capture('alpha', { actor: 'agent' });
    valid = false;
    assert.throws(() => driver.act('alpha', { type: 'key' }, { actor: 'agent' }), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert(driver.control('alpha', 'takeover').ok);
    assert(driver.status('alpha').ok);
    assert.equal(calls.filter(call => call.name === 'act').length, 0);
  });
  await check('屏幕Driver：截图目录与文件列表沿用原后端，不添加新存储', () => {
    const { manager, calls } = managerFixture();
    const driver = new BrowserScreenDriver({ manager });
    assert.equal(driver.shotsDir('alpha'), '/fixture/alpha/screens');
    assert.deepEqual(driver.shots('alpha', 3), [{ name: 'one.png', bytes: 42 }]);
    assert.deepEqual(calls[1].args, ['alpha', 3]);
  });
  await check('屏幕Driver：资源等待后的guard重新核对身份，不提前调用派发回调', () => {
    let queuedOptions, valid = true, acquisitions = 0, dispatched = 0;
    const { manager } = managerFixture({ navigate(_id, _url, options) { queuedOptions = options; return { ok: true }; } });
    const driver = new BrowserScreenDriver({ manager });
    driver.bindHost(ID, { assertAvailable() { if (!valid) throw Object.assign(Error('changed host'), { code: 'HOST_IDENTITY_UNAVAILABLE' }); } });
    const signal = new AbortController().signal;
    driver.navigate('alpha', 'https://example.test', { actor: 'agent', signal, holderId: 'run',
      beforeAcquire() { acquisitions++; }, beforeDispatch() { dispatched++; } });
    assert.equal(dispatched, 0); assert.equal(queuedOptions.signal, signal); assert.equal(queuedOptions.holderId, 'run');
    queuedOptions.beforeAcquire(); assert.equal(acquisitions, 1);
    valid = false; assert.throws(() => queuedOptions.beforeAcquire(), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    assert.equal(acquisitions, 1); assert.equal(dispatched, 0);
    assert.throws(() => driver.navigate('alpha', 'https://example.test', { actor: 'human', beforeAcquire: true }), { code: 'BAD_RESOURCE_GUARD' });
  });
  await check('屏幕Driver：资源名额、hold和物理关闭等待只薄转发', async () => {
    const waiting = Promise.resolve({ ok: true, closed: true }); let released = 0;
    const { manager } = managerFixture({ resources: () => ({ maxScreens: 2, inUse: 1 }),
      hold: (id, run) => { assert.equal(id, 'alpha'); assert.equal(run, 'run'); return () => released++; },
      whenClosed: () => waiting, closeAndWait: () => waiting, shutdown: () => waiting });
    const driver = new BrowserScreenDriver({ manager, hostId: ID });
    assert.deepEqual(driver.describe().resources, { maxScreens: 2, inUse: 1 });
    assert.deepEqual(driver.resources(), { maxScreens: 2, inUse: 1 });
    driver.hold('alpha', 'run')(); assert.equal(released, 1);
    assert.strictEqual(driver.whenClosed('alpha'), waiting);
    assert.strictEqual(driver.closeAndWait('alpha'), waiting);
    assert.strictEqual(driver.shutdown(), waiting);
    await waiting;
  });
  return results;
}

module.exports = { run, managerFixture };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; });
