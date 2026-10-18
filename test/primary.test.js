/** 主 bot 三条语义（A1）：纯规则，不碰磁盘、不发消息 */
'use strict';

const assert = require('assert');
const primary = require('../src/primary');

function bots(...ids) {
  return ids.map((id) => ({ id, name: id, channels: {} }));
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('有显式主 bot：就用它，并标明是用户设的', () => {
    const r = primary.resolve({ bots: bots('a', 'b'), primaryBotId: 'b' });
    assert.strictEqual(r.botId, 'b');
    assert.strictEqual(r.reason, 'explicit');
  });

  await check('主 bot 指向一个已被删掉的 id：落到现有机器人上，且原因不是 explicit', () => {
    const r = primary.resolve({ bots: bots('a', 'b'), primaryBotId: 'gone' });
    assert.strictEqual(r.botId, 'a');
    assert.strictEqual(r.reason, 'first-bot');
  });

  await check('只有一个机器人：它就是主 bot（不需要用户先设一遍）', () => {
    const r = primary.resolve({ bots: bots('solo'), primaryBotId: null });
    assert.strictEqual(r.botId, 'solo');
    assert.strictEqual(r.reason, 'only-bot');
  });

  await check('零个机器人：返回空，不编一个「默认机器人」出来', () => {
    const r = primary.resolve({ bots: [] });
    assert.strictEqual(r.botId, null);
    assert.strictEqual(r.reason, 'none');
    assert.ok(r.text.length > 0);
  });

  await check('启动默认选中：上次的会话还有效就留在那儿', () => {
    const s = primary.session({ bots: bots('a', 'b'), primaryBotId: 'a', activeId: 'b' });
    assert.strictEqual(s.activeId, 'b');
    assert.strictEqual(s.source, 'stored');
  });

  await check('启动默认选中：会话没了就落到主 bot，而不是 bots[0]', () => {
    const s = primary.session({ bots: bots('a', 'b'), primaryBotId: 'b', activeId: 'gone' });
    assert.strictEqual(s.activeId, 'b');
    assert.strictEqual(s.source, 'primary');
  });

  await check('派单：指定了机器人就按指定的派', () => {
    const p = primary.dispatchTarget({ bots: bots('a', 'b'), primaryBotId: 'a' }, 'b');
    assert.strictEqual(p.ok, true);
    assert.strictEqual(p.botId, 'b');
    assert.strictEqual(p.fallback, false);
    assert.strictEqual(p.origin, 'human');
  });

  await check('派单：没指定就按主 bot，并且明确标成兜底（origin 不是 human）', () => {
    const p = primary.dispatchTarget({ bots: bots('a', 'b'), primaryBotId: 'b' }, '');
    assert.strictEqual(p.ok, true);
    assert.strictEqual(p.botId, 'b');
    assert.strictEqual(p.fallback, true);
    assert.strictEqual(p.origin, 'primary-fallback');
    assert.ok(/主 bot/.test(p.message));
  });

  await check('派单：指定了一个不存在的机器人时不许悄悄改派给主 bot', () => {
    const p = primary.dispatchTarget({ bots: bots('a', 'b'), primaryBotId: 'a' }, 'gone');
    assert.strictEqual(p.ok, false);
    assert.strictEqual(p.code, 'NOT_FOUND');
  });

  await check('派单：一个机器人都没有时如实拒绝', () => {
    const p = primary.dispatchTarget({ bots: [], primaryBotId: null }, '');
    assert.strictEqual(p.ok, false);
    assert.strictEqual(p.code, 'NO_BOT');
  });

  await check('渠道消息：主人还在就按主人处理', () => {
    const r = primary.receiver({ bots: bots('a', 'b'), primaryBotId: 'a' }, 'b');
    assert.strictEqual(r.botId, 'b');
    assert.strictEqual(r.adopted, false);
  });

  await check('渠道消息：主人没了就交给主 bot，并说明原因', () => {
    const r = primary.receiver({ bots: bots('a', 'b'), primaryBotId: 'a' }, 'gone');
    assert.strictEqual(r.botId, 'a');
    assert.strictEqual(r.adopted, true);
    assert.strictEqual(r.reason, 'owner-gone');
  });

  await check('渠道消息：一个机器人都没有时不假装能接', () => {
    const r = primary.receiver({ bots: [], primaryBotId: null }, 'gone');
    assert.strictEqual(r.botId, null);
    assert.strictEqual(r.adopted, false);
  });

  await check('删除清算：绑过入站渠道的交给主 bot 接管', () => {
    const plan = primary.planOrphans(
      [{ id: 'a', name: 'A', channels: {} }, { id: 'b', name: 'B', channels: { telegram: { connected: true } } }],
      [{ id: 'a', name: 'A', channels: {} }]
    );
    assert.strictEqual(plan.length, 1);
    assert.strictEqual(plan[0].botId, 'b');
    assert.strictEqual(plan[0].action, 'adopt');
    assert.strictEqual(plan[0].to, 'a');
  });

  await check('删除清算：没绑渠道的直接释放，不占用接管名额', () => {
    const plan = primary.planOrphans(
      [{ id: 'a', channels: {} }, { id: 'c', name: 'C', channels: {} }],
      [{ id: 'a', channels: {} }]
    );
    assert.strictEqual(plan.length, 1);
    assert.strictEqual(plan[0].action, 'release');
    assert.strictEqual(plan[0].to, null);
  });

  await check('删除清算：最后一个机器人被删时只能释放（没有接管方）', () => {
    const plan = primary.planOrphans([{ id: 'a', channels: { telegram: { connected: true } } }], []);
    assert.strictEqual(plan[0].action, 'release');
  });

  await check('删除清算：删的是没绑渠道的机器人时不出现在计划里', () => {
    const plan = primary.planOrphans(
      [{ id: 'a', channels: {} }, { id: 'b', channels: {} }],
      [{ id: 'a', channels: {} }]
    );
    assert.strictEqual(plan.length, 1);
    assert.strictEqual(plan[0].action, 'release');
  });

  return results;
}

module.exports = { run };
