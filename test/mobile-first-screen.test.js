/**
 * 手机窄屏首屏的判定逻辑（纯函数）。
 *
 * 盯的是四件容易做错的事：
 *   1. 窄屏判据不能凭猜 —— 拿不到宽度就按桌面走，别把桌面塞进手机布局；
 *   2. 没有主 bot 时不许拿「第一个 bot」顶替，也不许画「主」标识；
 *   3. 首屏默认进主 bot 的对话，而不是停在「选一个 bot」的空态；
 *   4. 宽度回到桌面后，抽屉状态必须收敛，不能留一个谁也没点开的侧栏。
 */
'use strict';

const assert = require('assert');
const mobile = require('../src/mobile-first-screen');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };
  const bots = [
    { id: 'b2', name: '芽芽', avatar: 'sprout', color: '#22c55e' },
    { id: 'b1', name: '门门', avatar: 'peek', color: '#2878f2' }
  ];

  await check('窄屏只认 560 及以下，未知宽度不算窄屏', () => {
    assert.equal(mobile.NARROW_MAX, 560);
    assert.equal(mobile.isNarrow(390), true);
    assert.equal(mobile.isNarrow(560), true);
    assert.equal(mobile.isNarrow(561), false);
    assert.equal(mobile.isNarrow(1440), false);
    assert.equal(mobile.isNarrow(0), false);
    assert.equal(mobile.isNarrow(-10), false);
    assert.equal(mobile.isNarrow(undefined), false);
    assert.equal(mobile.isNarrow(NaN), false);
    assert.equal(mobile.isNarrow('390'), false, '字符串不算宽度，避免把 "390px" 当数字');
  });

  await check('主 bot 只认 primaryBotId，认不出就 null', () => {
    assert.equal(mobile.pickPrimary(bots, 'b1').name, '门门');
    assert.equal(mobile.pickPrimary(bots, 'b2').name, '芽芽');
    assert.equal(mobile.pickPrimary(bots, 'missing'), null);
    assert.equal(mobile.pickPrimary(bots, null), null);
    assert.equal(mobile.pickPrimary(bots, ''), null);
    assert.equal(mobile.pickPrimary([], 'b1'), null);
    assert.equal(mobile.pickPrimary(null, 'b1'), null);
  });

  await check('首屏进哪段对话：active → 主 bot → 第一个 → 空', () => {
    assert.equal(mobile.pickActive(bots, 'b2', 'b1').id, 'b2', 'active 有效时尊重用户当下的选择');
    assert.equal(mobile.pickActive(bots, 'gone', 'b1').id, 'b1', 'active 失效时进主 bot，不是第一个');
    assert.equal(mobile.pickActive(bots, null, 'b1').id, 'b1');
    assert.equal(mobile.pickActive(bots, null, null).id, 'b2', '没有主 bot 才退到第一个');
    assert.equal(mobile.pickActive([], null, 'b1'), null, '一个 bot 都没有返回空，交给就绪清单');
    assert.equal(mobile.pickActive(bots, 'b1', 'gone').id, 'b1', '主 bot 失效时仍尊重 active');
  });

  await check('顶栏优先显示主 bot，并标出「主机器人」', () => {
    const bar = mobile.barModel(bots, 'b1', 'b2');
    assert.equal(bar.visible, true);
    assert.equal(bar.botId, 'b1');
    assert.equal(bar.label, '门门');
    assert.equal(bar.hint, '主机器人');
    assert.equal(bar.primary, true);
    assert.equal(bar.avatar, 'peek');
    assert.equal(bar.color, '#2878f2');
    assert.equal(bar.active, false, '正在看的不是它时要如实说');
  });

  await check('主 bot 就是当前对话时 active 为真', () => {
    const bar = mobile.barModel(bots, 'b1', 'b1');
    assert.equal(bar.botId, 'b1');
    assert.equal(bar.primary, true);
    assert.equal(bar.active, true);
  });

  await check('没有主 bot 时显示当前对话，但不伪造「主」', () => {
    const bar = mobile.barModel(bots, null, 'b2');
    assert.equal(bar.botId, 'b2');
    assert.equal(bar.primary, false, '空着比标一个假的主更好');
    assert.equal(bar.hint, '当前对话');
    const ghost = mobile.barModel(bots, 'missing', null);
    assert.equal(ghost.botId, 'b2');
    assert.equal(ghost.primary, false, 'primaryBotId 指向不存在的 bot 时同样不许标主');
  });

  await check('没有 bot 时顶栏整个不显示', () => {
    const bar = mobile.barModel([], null, null);
    assert.equal(bar.visible, false);
    assert.equal(bar.label, '');
    assert.equal(bar.primary, false);
    assert.equal(mobile.barModel(null, 'b1', 'b1').visible, false);
  });

  await check('名字缺失或只有空白时给「未命名机器人」，不是空串', () => {
    assert.equal(mobile.nameOf({ id: 'x', name: '  芽芽  ' }), '芽芽');
    assert.equal(mobile.nameOf({ id: 'x', name: '   ' }), mobile.UNNAMED);
    assert.equal(mobile.nameOf({ id: 'x' }), mobile.UNNAMED);
    assert.equal(mobile.barModel([{ id: 'x' }], 'x', 'x').label, mobile.UNNAMED);
  });

  await check('坏数据不抛异常', () => {
    assert.doesNotThrow(() => mobile.barModel([null, undefined, 0, 'x', { name: '无 id' }], 'x', 'y'));
    assert.equal(mobile.barModel([null, { name: '无 id' }], null, null).visible, false);
    assert.equal(mobile.isNarrow(null), false);
  });

  await check('回到桌面宽度时抽屉收敛为关闭', () => {
    assert.equal(mobile.reconcileDrawer(true, 1440), false, '桌面不许带着手机抽屉');
    assert.equal(mobile.reconcileDrawer(true, 390), true);
    assert.equal(mobile.reconcileDrawer(false, 390), false);
    assert.equal(mobile.reconcileDrawer(false, 1440), false);
    assert.equal(mobile.reconcileDrawer(true, undefined), false);
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { console.log(r.join('\n')); if (r.some((x) => x.startsWith('FAIL'))) process.exit(1); });
}
