/**
 * 侧栏分组的判定逻辑（纯函数）。
 *
 * 盯的是四件容易做错的事：
 *   1. 主 bot 的位置不能被分组挤走 —— 即便它身上还留着 groupId；
 *   2. 没有分组时，列表必须与没有这个功能时一致（顺序、内容都不动），分组是可选动作；
 *   3. 删组只删组：组里的 bot 回落到未分组，一个都不丢；组被删了但 bot 还带着旧 id 时也不丢；
 *   4. 坏数据（null / 重名 / 空名 / 超长 / 组数超上限 / 未知 id）不抛异常，也不产生重复组。
 */
'use strict';

const assert = require('assert');
const groups = require('../src/sidebar-groups');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };
  const bot = (id, extra) => Object.assign({ id, name: id, messages: [], createdAt: 1 }, extra || {});
  const ids = (list) => list.map((b) => b.id);

  /* ---------- 一、没有分组时：与以前完全一样 ---------- */

  await check('没有分组：只给主 bot + 一段未分组，不画「未分组」标题', () => {
    const out = groups.layout({ bots: [bot('a'), bot('b')], groups: [], primaryBotId: 'b' });
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].kind, 'primary');
    assert.strictEqual(out[0].bot.id, 'b');
    assert.strictEqual(out[1].kind, 'ungrouped');
    assert.deepStrictEqual(ids(out[1].bots), ['a']);
  });

  await check('没有分组：未分组那段保持原顺序，不按活跃度重排', () => {
    const out = groups.layout({
      bots: [bot('old', { createdAt: 1 }), bot('new', { createdAt: 99 })],
      groups: [], primaryBotId: null
    });
    assert.strictEqual(out.length, 1);
    assert.deepStrictEqual(ids(out[0].bots), ['old', 'new']);
  });

  /* ---------- 二、主 bot 不进组 ---------- */

  await check('主 bot 身上还留着 groupId，也仍然排最上面、不进组', () => {
    const list = [{ id: 'g1', name: '工作', collapsed: false }];
    const out = groups.layout({
      bots: [bot('a', { groupId: 'g1' }), bot('p', { groupId: 'g1' })],
      groups: list, primaryBotId: 'p'
    });
    assert.strictEqual(out[0].kind, 'primary');
    assert.strictEqual(out[0].bot.id, 'p');
    const g = out.filter((s) => s.kind === 'group')[0];
    assert.deepStrictEqual(ids(g.bots), ['a'], '主 bot 不能同时出现在组里');
  });

  await check('主 bot 不存在（被删了）：不编一个空的主 bot 段出来', () => {
    const out = groups.layout({ bots: [bot('a')], groups: [], primaryBotId: 'gone' });
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].kind, 'ungrouped');
  });

  /* ---------- 三、组内排序与空组 ---------- */

  await check('组内按最近活跃排序：最后一条消息时间优先，没消息用 createdAt', () => {
    const list = [{ id: 'g1', name: '工作', collapsed: false }];
    const out = groups.layout({
      bots: [
        bot('quiet', { groupId: 'g1', createdAt: 50 }),
        bot('chatty', { groupId: 'g1', createdAt: 1, messages: [{ role: 'user', text: 'hi', ts: 900 }] }),
        bot('mid', { groupId: 'g1', createdAt: 1, messages: [{ ts: 90 }] })
      ],
      groups: list, primaryBotId: null
    });
    const g = out.filter((s) => s.kind === 'group')[0];
    assert.deepStrictEqual(ids(g.bots), ['chatty', 'mid', 'quiet']);
  });

  await check('贾维斯会话也算活跃：只在那段聊过的 bot 不该沉底', () => {
    const list = [{ id: 'g1', name: '工作', collapsed: false }];
    const out = groups.layout({
      bots: [
        bot('a', { groupId: 'g1', createdAt: 1 }),
        bot('b', { groupId: 'g1', createdAt: 1, jarvis: { messages: [{ ts: 500 }] } })
      ],
      groups: list, primaryBotId: null
    });
    assert.deepStrictEqual(ids(out[0].bots), ['b', 'a']);
  });

  await check('空分组照样给出来（否则刚建的组会立刻消失）', () => {
    const list = [{ id: 'g1', name: '空的', collapsed: false }];
    const out = groups.layout({ bots: [bot('a')], groups: list, primaryBotId: null });
    const g = out.filter((s) => s.kind === 'group')[0];
    assert.deepStrictEqual(g.bots, []);
    assert.strictEqual(g.name, '空的');
  });

  await check('所有 bot 都进了组：不再画多余的「未分组」段', () => {
    const list = [{ id: 'g1', name: '工作', collapsed: false }];
    const out = groups.layout({ bots: [bot('a', { groupId: 'g1' })], groups: list, primaryBotId: null });
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].kind, 'group');
  });

  /* ---------- 四、组不存在 / 坏数据 ---------- */

  await check('bot 带着一个已被删掉的 groupId：回落到未分组，不丢', () => {
    const out = groups.layout({ bots: [bot('a', { groupId: 'gone' })], groups: [{ id: 'g1', name: '工作' }], primaryBotId: null });
    const un = out.filter((s) => s.kind === 'ungrouped')[0];
    assert.deepStrictEqual(ids(un.bots), ['a']);
  });

  await check('输入残缺（null / 字符串 / 缺字段）不抛异常', () => {
    assert.deepStrictEqual(groups.layout(null), []);
    assert.deepStrictEqual(groups.layout({ bots: 'x', groups: 'y' }), []);
    assert.deepStrictEqual(groups.normalize(null), []);
    assert.deepStrictEqual(groups.normalize([null, 1, 'g', {}]), []);
  });

  await check('归一化：丢掉非法 id、空名、重名（不区分大小写）', () => {
    const out = groups.normalize([
      { id: 'g1', name: '工作' },
      { id: 'g1', name: '重复 id' },
      { id: 'g2', name: '  工作  ' },
      { id: 'bad id', name: '非法' },
      { id: 'g3', name: '   ' },
      { id: 'g4', name: '生活', collapsed: true }
    ]);
    assert.deepStrictEqual(out.map((g) => g.id), ['g1', 'g4']);
    assert.strictEqual(out[1].collapsed, true);
  });

  await check('归一化：名字去空白、压多余空格、截到 24 字', () => {
    const out = groups.normalize([{ id: 'g1', name: '  客户   支持  ' }, { id: 'g2', name: 'x'.repeat(40) }]);
    assert.strictEqual(out[0].name, '客户 支持');
    assert.strictEqual(out[1].name.length, groups.MAX_NAME);
  });

  /* ---------- 五、增删改名 ---------- */

  await check('建组：名字去掉首尾空白后落库', () => {
    const r = groups.create([], '  工作  ', { seed: 1 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.groups.length, 1);
    assert.strictEqual(r.groups[0].name, '工作');
    assert.strictEqual(r.groups[0].collapsed, false);
  });

  await check('建组：空名 / 重名被拒，且原有分组不被改动', () => {
    const base = [{ id: 'g1', name: '工作' }];
    assert.strictEqual(groups.create(base, '   ', {}).ok, false);
    const dup = groups.create(base, '工作', {});
    assert.strictEqual(dup.ok, false);
    assert.strictEqual(dup.groups.length, 1);
    assert.ok(dup.message.includes('工作'));
  });

  await check('建组：最多 20 个', () => {
    const many = Array.from({ length: groups.MAX_GROUPS }, (_, i) => ({ id: 'g' + i, name: '组' + i }));
    const r = groups.create(many, '再多一个', {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.groups.length, groups.MAX_GROUPS);
  });

  await check('新 id 不与已有的撞车', () => {
    const existing = [{ id: 'g1abc', name: 'a' }];
    assert.notStrictEqual(groups.newId(existing, 1), 'g1abc');
  });

  await check('改名：改得动；改成别的组已有的名字被拒', () => {
    const base = [{ id: 'g1', name: '工作' }, { id: 'g2', name: '生活' }];
    const ok = groups.rename(base, 'g2', ' 生活日常 ');
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.groups[1].name, '生活日常');
    const dup = groups.rename(base, 'g2', '工作');
    assert.strictEqual(dup.ok, false);
    const missing = groups.rename(base, 'nope', '随便');
    assert.strictEqual(missing.ok, false);
  });

  await check('删组：组没了，组里的 bot 回落到未分组，一个都不丢', () => {
    const base = [{ id: 'g1', name: '工作' }, { id: 'g2', name: '生活' }];
    const bots = [bot('a', { groupId: 'g1' }), bot('b', { groupId: 'g2' }), bot('c')];
    const r = groups.remove(base, bots, 'g1');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.groups.map((g) => g.id), ['g2']);
    assert.strictEqual(r.bots.length, 3);
    assert.strictEqual(r.bots.filter((b) => b.id === 'a')[0].groupId, null);
    assert.strictEqual(r.bots.filter((b) => b.id === 'b')[0].groupId, 'g2');
  });

  await check('删组：组不存在就如实说不存在，不动数据', () => {
    const r = groups.remove([{ id: 'g1', name: '工作' }], [bot('a', { groupId: 'g1' })], 'gone');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.bots[0].groupId, 'g1');
  });

  await check('折叠：只改那一个组，重启后仍在（随快照落盘）', () => {
    const base = [{ id: 'g1', name: '工作' }, { id: 'g2', name: '生活' }];
    const out = groups.setCollapsed(base, 'g1', true);
    assert.strictEqual(out[0].collapsed, true);
    assert.strictEqual(out[1].collapsed, false);
    assert.strictEqual(groups.setCollapsed(out, 'g1', false)[0].collapsed, false);
  });

  await check('放机器人进组：组不存在就拒绝，不静默塞进空组', () => {
    const base = [{ id: 'g1', name: '工作' }];
    assert.deepStrictEqual(groups.assignable('g1', base), { ok: true, groupId: 'g1' });
    assert.deepStrictEqual(groups.assignable(null, base), { ok: true, groupId: null });
    assert.strictEqual(groups.assignable('gone', base).ok, false);
  });

  await check('hasGroups：有没有分组决定画不画组头', () => {
    assert.strictEqual(groups.hasGroups([]), false);
    assert.strictEqual(groups.hasGroups(null), false);
    assert.strictEqual(groups.hasGroups([{ id: 'g1', name: '工作' }]), true);
  });

  /* ---------- 六、拖拽换组 ---------- */

  await check('拖进组：ok 且 changed，只说该改成什么、不动传入的对象', () => {
    const list = [{ id: 'g1', name: '工作' }];
    const bots = [bot('a'), bot('p')];
    const r = groups.moveBot(bots, { botId: 'a', groupId: 'g1', groups: list, primaryBotId: 'p' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.groupId, 'g1');
    assert.strictEqual(r.from, null);
    assert.strictEqual(bots[0].groupId, undefined, '判定不该就地改数据，写盘由调用方做');
  });

  await check('拖出组：groupId=null 就是把 groupId 清掉', () => {
    const list = [{ id: 'g1', name: '工作' }];
    const bots = [bot('a', { groupId: 'g1' })];
    const r = groups.moveBot(bots, { botId: 'a', groupId: null, groups: list, primaryBotId: null });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.groupId, null);
    assert.strictEqual(r.from, 'g1');
  });

  await check('拖回原来那一组：ok 但 changed=false（不算失败，也不用写盘）', () => {
    const list = [{ id: 'g1', name: '工作' }];
    const bots = [bot('a', { groupId: 'g1' })];
    const same = groups.moveBot(bots, { botId: 'a', groupId: 'g1', groups: list, primaryBotId: null });
    assert.strictEqual(same.ok, true);
    assert.strictEqual(same.changed, false);
    // 已经在未分组，再往未分组拖也一样
    const un = groups.moveBot([bot('b')], { botId: 'b', groupId: null, groups: list, primaryBotId: null });
    assert.strictEqual(un.ok, true);
    assert.strictEqual(un.changed, false);
  });

  await check('主 bot 拖不动：拒绝并说明原因，不悄悄改 groupId', () => {
    const list = [{ id: 'g1', name: '工作' }];
    const r = groups.moveBot([bot('p', { groupId: 'g1' })], { botId: 'p', groupId: null, groups: list, primaryBotId: 'p' });
    assert.strictEqual(r.ok, false);
    assert.ok(/主 bot/.test(r.message));
    assert.strictEqual(r.changed, false);
  });

  await check('拖向一个不存在的组 / 拖一个不存在的机器人：都拒绝，不静默塞进未分组', () => {
    const list = [{ id: 'g1', name: '工作' }];
    const gone = groups.moveBot([bot('a')], { botId: 'a', groupId: 'gone', groups: list, primaryBotId: null });
    assert.strictEqual(gone.ok, false);
    assert.strictEqual(gone.groupId, null);
    const ghost = groups.moveBot([bot('a')], { botId: 'nope', groupId: 'g1', groups: list, primaryBotId: null });
    assert.strictEqual(ghost.ok, false);
    assert.ok(/不存在/.test(ghost.message));
  });

  /* ---------- 七、拖拽调组顺序 ---------- */

  const three = [{ id: 'g1', name: '一' }, { id: 'g2', name: '二' }, { id: 'g3', name: '三' }];

  await check('组顺序：末尾的组拖到最前 / 最前的拖到最后', () => {
    const toTop = groups.moveGroup(three, 'g3', 0);
    assert.strictEqual(toTop.ok, true);
    assert.strictEqual(toTop.changed, true);
    assert.deepStrictEqual(toTop.groups.map((g) => g.id), ['g3', 'g1', 'g2']);
    const toEnd = groups.moveGroup(three, 'g1', 2);
    assert.deepStrictEqual(toEnd.groups.map((g) => g.id), ['g2', 'g3', 'g1']);
  });

  await check('组顺序：toIndex 是「拿掉被拖动的那个之后」的下标', () => {
    // 三组里把 g1 拿掉剩 [g2,g3]；插到下标 1 = 夹在 g2 与 g3 之间
    const r = groups.moveGroup(three, 'g1', 1);
    assert.deepStrictEqual(r.groups.map((g) => g.id), ['g2', 'g1', 'g3']);
    assert.strictEqual(r.from, 0);
    assert.strictEqual(r.to, 1);
  });

  await check('组顺序：越界夹到端点（手指划出列表不算失败）', () => {
    assert.deepStrictEqual(groups.moveGroup(three, 'g2', 99).groups.map((g) => g.id), ['g1', 'g3', 'g2']);
    assert.deepStrictEqual(groups.moveGroup(three, 'g2', -5).groups.map((g) => g.id), ['g2', 'g1', 'g3']);
    assert.deepStrictEqual(groups.moveGroup(three, 'g2', 'x').groups.map((g) => g.id), ['g1', 'g2', 'g3']);
  });

  await check('组顺序：挪回原位 changed=false，顺序一个字都不动', () => {
    const r = groups.moveGroup(three, 'g2', 1);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, false);
    assert.deepStrictEqual(r.groups.map((g) => g.id), ['g1', 'g2', 'g3']);
  });

  await check('组顺序：组不存在就报错，原顺序原样退回', () => {
    const r = groups.moveGroup(three, 'gone', 0);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.changed, false);
    assert.deepStrictEqual(r.groups.map((g) => g.id), ['g1', 'g2', 'g3']);
  });

  await check('组顺序：坏输入（null / 空数组）不抛异常', () => {
    assert.deepStrictEqual(groups.moveGroup(null, 'g1', 0).groups, []);
    assert.strictEqual(groups.moveGroup(null, 'g1', 0).ok, false);
    assert.deepStrictEqual(groups.moveGroup([{ id: 'g1', name: '一' }], 'g1', 0).groups.map((g) => g.id), ['g1']);
  });

  /* ---------- 八、落点计算 ---------- */

  await check('落点：上半插到它前面，下半插到它后面', () => {
    const heads = [{ id: 'g1', top: 100, bottom: 130 }, { id: 'g2', top: 130, bottom: 160 }];
    assert.strictEqual(groups.dropIndex(heads, 90), 0, '落在第一个上面 = 最前');
    assert.strictEqual(groups.dropIndex(heads, 110), 0, '第一个的上半');
    assert.strictEqual(groups.dropIndex(heads, 128), 1, '第一个的下半 = 第二个之前');
    assert.strictEqual(groups.dropIndex(heads, 140), 1, '第二个的上半');
    assert.strictEqual(groups.dropIndex(heads, 200), 2, '都在下方 = 末尾');
  });

  await check('落点：只有一个组 / 空名单', () => {
    assert.strictEqual(groups.dropIndex([], 100), 0);
    assert.strictEqual(groups.dropIndex(null, 100), 0);
    assert.strictEqual(groups.dropIndex([{ id: 'g1', top: 10, bottom: 20 }], 5), 0);
    assert.strictEqual(groups.dropIndex([{ id: 'g1', top: 10, bottom: 20 }], 15), 1);
  });

  await check('落点：坐标残缺不抛异常（缺坐标当 0 点算，落在它后面）', () => {
    assert.strictEqual(groups.dropIndex([{ id: 'g1' }], 5), 1);
    assert.strictEqual(groups.dropIndex([{ id: 'g1', top: 100 }], 120), 1);
    assert.strictEqual(groups.dropIndex([null, undefined], 120), 2);
    assert.strictEqual(groups.dropIndex([{ top: 0, bottom: 10 }], NaN), 1);
  });

  return results;
}

module.exports = { run };
