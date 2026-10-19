/**
 * 打包空间预检的判定（纯函数）。
 *
 * 盯的是四件事：
 *   1. 空间低于门槛必须失败，并且说清「还差多少」——不写数字等于让人自己猜；
 *   2. 刚好等于门槛算通过（不要在边界上抖）；
 *   3. 读不到可用空间时放行但明说，不让一次探测失败把打包堵死；
 *   4. 字节格式化在 GHz 级和 KB 级都要读得懂（提示里出现 3.0GB 而不是 3221225472）。
 */
'use strict';

const assert = require('assert');
const preflight = require('../scripts/build-preflight');

const GB = 1024 * 1024 * 1024;

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('空间充足：通过，且报出可用空间', () => {
    const r = preflight.evaluate({ availableBytes: 20 * GB });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.known, true);
    assert.strictEqual(r.shortfallBytes, 0);
    assert.match(r.message, /20GB/, r.message);
    assert.strictEqual(r.hint, '');
  });

  await check('空间不足：失败，并写清还差多少（不是只报门槛）', () => {
    const r = preflight.evaluate({ availableBytes: 1.5 * GB });
    assert.strictEqual(r.ok, false);
    assert.ok(r.shortfallBytes > 1.4 * GB && r.shortfallBytes <= 3 * GB, 'shortfall=' + r.shortfallBytes);
    assert.match(r.message, /还差/);
    assert.match(r.message, /1\.5GB/, r.message);
    assert.match(r.hint, /EAGAIN/, '提示要说清磁盘写满会把 dmg 弄坏');
    assert.match(r.hint, /grokbot-build-\*/, '提示要给可执行的清理命令');
  });

  await check('刚好等于门槛：通过（边界不掉进失败）', () => {
    const r = preflight.evaluate({ availableBytes: 3 * GB });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.shortfallBytes, 0);
  });

  await check('差一个字节：失败，shortfall 为 1', () => {
    const r = preflight.evaluate({ availableBytes: 3 * GB - 1 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.shortfallBytes, 1);
  });

  await check('门槛可覆盖（OPENBOT_BUILD_MIN_FREE 用到的 requiredBytes）', () => {
    const r = preflight.evaluate({ availableBytes: 2 * GB, requiredBytes: 1 * GB });
    assert.strictEqual(r.ok, true);
    const r2 = preflight.evaluate({ availableBytes: 2 * GB, requiredBytes: 4 * GB });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.shortfallBytes, 2 * GB);
  });

  await check('读不到可用空间：放行但明说跳过预检（已知为 unknown，不当成 0）', () => {
    const r = preflight.evaluate({ availableBytes: NaN });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.known, false);
    assert.match(r.message, /跳过预检/);
    assert.doesNotMatch(r.message, /不足/);
  });

  await check('零空间：失败，shortfall 等于门槛', () => {
    const r = preflight.evaluate({ availableBytes: 0 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.shortfallBytes, preflight.DEFAULT_REQUIRED_BYTES);
  });

  await check('格式化：B / KB / MB / GB 都读得懂，且不出现无单位的长数字', () => {
    assert.strictEqual(preflight.formatBytes(512), '512B');
    assert.strictEqual(preflight.formatBytes(2048), '2.0KB');
    assert.strictEqual(preflight.formatBytes(5 * 1024 * 1024), '5.0MB');
    assert.strictEqual(preflight.formatBytes(3 * GB), '3.0GB');
    assert.strictEqual(preflight.formatBytes(NaN), '未知');
  });

  await check('真实磁盘探测：本机当前目录能读出一个有限的可用空间', () => {
    const r = preflight.checkPath(__dirname);
    assert.strictEqual(typeof r.ok, 'boolean');
    if (r.known) assert.ok(r.availableBytes > 0, '可用空间应大于 0');
  });

  return results;
}

module.exports = { run };
