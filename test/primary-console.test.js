/**
 * 主 bot 控制台的数字口径（纯函数）。
 *
 * 这里盯的不是「三个格子能不能画出来」，而是**数字须是真的**：
 *   1. 拿不到就说「未知」，绝不写 0 顶替（0 是「真的一条都没有」这条事实）；
 *   2. 只认数字 —— '3' / NaN / Infinity / 负数 一律当不知道；
 *   3. 小数向下取整，不把 1.9 说成 2 个；
 *   4. 只在主 bot 的会话里出现，认不出主 bot 就不显示。
 */
'use strict';

const assert = require('assert');
const pc = require('../src/primary-console');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('三项都拿到时，值就是主进程给的值', () => {
    const m = pc.build({ bots: 3, running: 1, channels: 2 });
    assert.equal(m.tiles.length, 3);
    assert.deepEqual(m.tiles.map((t) => t.key), ['bots', 'running', 'channels']);
    assert.deepEqual(m.tiles.map((t) => t.value), ['3', '1', '2']);
    assert.deepEqual(m.tiles.map((t) => t.unit), ['个', '个', '条']);
    assert.equal(m.unknown.length, 0);
    assert.equal(m.tone, 'busy');
  });

  await check('0 是事实，不是未知（真的一条渠道都没接）', () => {
    const m = pc.build({ bots: 1, running: 0, channels: 0 });
    assert.deepEqual(m.tiles.map((t) => t.value), ['1', '0', '0']);
    assert.ok(m.tiles.every((t) => t.known), '0 必须算「知道」');
    assert.equal(m.unknown.length, 0);
    assert.equal(m.tone, 'calm');
  });

  await check('拿不到的那一项写「未知」，其它项不受影响', () => {
    const m = pc.build({ bots: 2, running: null, channels: 1 });
    const runTile = m.tiles.find((t) => t.key === 'running');
    assert.equal(runTile.value, pc.UNKNOWN);
    assert.equal(runTile.known, false);
    assert.equal(runTile.unit, '', '未知不该带单位，别写成「未知 个」');
    assert.deepEqual(m.unknown, ['派单在跑']);
    assert.equal(m.tiles.find((t) => t.key === 'bots').value, '2');
    assert.equal(m.tone, 'warn', '有未知时状态必须提醒，不能画成安稳');
  });

  await check('字符串 / NaN / Infinity / 负数都不算数字', () => {
    ['3', NaN, Infinity, -1, -0.5, {}, [], true].forEach((bad) => {
      assert.equal(pc.count(bad), null, '不该把 ' + String(bad) + ' 当成计数');
    });
    const m = pc.build({ bots: '3', running: NaN, channels: -2 });
    assert.ok(m.tiles.every((t) => !t.known), '三项都必须写未知');
    assert.deepEqual(m.unknown, ['机器人', '派单在跑', '渠道在线']);
  });

  await check('小数向下取整：不把 1.9 说成 2 个', () => {
    assert.equal(pc.count(1.9), 1);
    assert.equal(pc.build({ bots: 1.9 }).tiles[0].value, '1');
    assert.equal(pc.count(0.4), 0);
  });

  await check('整个 facts 拿不到（null / 非对象）时三项全未知，且没有一个 0', () => {
    [null, undefined, 'oops', 42].forEach((bad) => {
      const m = pc.build(bad);
      assert.ok(m.tiles.every((t) => !t.known), '三项都该是未知');
      assert.equal(m.tone, 'warn');
      assert.ok(!m.tiles.some((t) => t.value === '0'), '不许出现 0 —— 那是编的');
      assert.equal(m.headline, '主进程的事实一项都没读到');
    });
  });

  await check('部分未知时标题如实写「还有 N 项没读到」，且不编数值', () => {
    const m = pc.build({ bots: 3, running: null, channels: null });
    assert.equal(m.headline, '3 个机器人，还有 2 项没读到');
    assert.ok(m.headline.indexOf('0') < 0, '标题里不该冒出 0');
  });

  await check('排队数只进副标题；未知或 0 时不写', () => {
    assert.equal(pc.build({ bots: 1, running: 1, channels: 1, queued: 2 }).sub, '另有 2 个派单排队');
    assert.equal(pc.build({ bots: 1, running: 1, channels: 1, queued: 0 }).sub, '');
    assert.equal(pc.build({ bots: 1, running: 1, channels: 1 }).sub, '');
    assert.equal(pc.build({ bots: 1, running: 1, channels: 1, queued: null }).sub, '');
  });

  await check('只在主 bot 的会话里显示：认不出主 bot 就不显示', () => {
    assert.equal(pc.applies('b1', 'b1'), true);
    assert.equal(pc.applies('b2', 'b1'), false);
    assert.equal(pc.applies('b1', null), false, '没有主 bot 时不许拿当前对话顶替');
    assert.equal(pc.applies(null, 'b1'), false);
    assert.equal(pc.applies('', ''), false);
  });

  await check('未知压过忙碌：可能还有看不见的事，不画成绿', () => {
    const m = pc.build({ bots: 1, running: 3, channels: null });
    assert.equal(m.tone, 'warn');
  });

  return results;
}

module.exports = { run };
