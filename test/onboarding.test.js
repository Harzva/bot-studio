/**
 * 第一屏就绪清单的措辞与判定（零机器人引导）。
 *
 * 盯的是「会不会说错话」：
 *   1. 有 Key ≠ 能连通 —— 文案不能写「已验证」「正常」这类结论；
 *   2. 没有 Key 时不能假装能回答，也不能把「接入本机执行器」算成已完成；
 *   3. 主机器人是从 primaryBotId 读出来的名字，读不到就说读不到，不挑 bots[0] 顶上；
 *   4. 可选步骤不进「还差 N 步」，否则用户永远差一步；
 *   5. 输入残缺（null / 字符串 / 缺字段）不抛异常 —— 首屏不能因为数据脏而白屏。
 */
'use strict';

const assert = require('assert');
const { readiness, ACTION_MODEL, ACTION_BOT, ACTION_AGENTS } = require('../src/onboarding');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };
  const step = (r, id) => r.steps.filter((s) => s.id === id)[0];

  await check('零机器人 + 没 Key：首屏是「先把主机器人立起来」，还差 2 步', () => {
    const r = readiness({ model: { hasKey: false, source: 'none' }, bots: [], channels: {} });
    assert.strictEqual(r.headline, '先把主机器人立起来');
    assert.strictEqual(r.ready, false);
    assert.strictEqual(r.remaining, 2);
    assert.strictEqual(r.progress, '还差 2 步');
    assert.strictEqual(r.next.id, 'model');
    assert.strictEqual(r.steps.length, 3);
  });

  await check('零机器人 + 没 Key：下一步是填 Key，另给一条本机执行器的路', () => {
    const r = readiness({ model: { hasKey: false }, bots: [] });
    const model = step(r, 'model');
    assert.strictEqual(model.done, false);
    assert.strictEqual(model.action.id, ACTION_MODEL);
    assert.strictEqual(model.action.label, '填一个 API Key');
    assert.strictEqual(model.alt.id, ACTION_AGENTS);
    assert.match(model.detail, /还没有 Key/);
  });

  await check('有 Key 时只说「已保存」，不说「已验证」', () => {
    const r = readiness({ model: { hasKey: true, source: 'profile', model: 'grok-4' }, bots: [] });
    const model = step(r, 'model');
    assert.strictEqual(model.done, true);
    assert.match(model.detail, /已保存/);
    assert.match(model.detail, /测试连接/);
    assert.ok(!/已验证|可以正常|连通正常/.test(model.detail), '不能替用户宣布连通正常');
    assert.strictEqual(model.alt, null);
    assert.strictEqual(model.action.label, '查看模型设置');
    assert.strictEqual(r.next.id, 'bot');
    assert.strictEqual(r.remaining, 1);
  });

  await check('环境变量里的 Key 要单独说，别让用户去设置里找', () => {
    const r = readiness({ model: { hasKey: true, source: 'env' }, bots: [] });
    assert.match(step(r, 'model').detail, /环境变量/);
  });

  await check('有机器人没 Key：标题直接说它不会说话，并交代「不会假装回答」', () => {
    const r = readiness({
      model: { hasKey: false }, primaryBotId: 'b1',
      bots: [{ id: 'b1', name: '工作助手' }], channels: {}
    });
    assert.strictEqual(r.headline, '机器人建好了，但它还不会说话');
    assert.match(r.subline, /不会假装回答/);
    assert.strictEqual(r.ready, false);
    assert.strictEqual(r.remaining, 1);
    assert.strictEqual(r.next.id, 'model');
    assert.strictEqual(step(r, 'bot').done, true);
  });

  await check('主机器人名字从 primaryBotId 读，读不到就说不确定', () => {
    const bots = [{ id: 'b1', name: '甲' }, { id: 'b2', name: '乙' }];
    const hit = readiness({ model: { hasKey: true }, bots, primaryBotId: 'b2' });
    assert.match(step(hit, 'bot').detail, /「乙」/);
    const miss = readiness({ model: { hasKey: true }, bots, primaryBotId: 'nope' });
    assert.match(step(miss, 'bot').detail, /还没定下主机器人/);
    assert.ok(!/「甲」/.test(step(miss, 'bot').detail), '不能挑第一个顶上');
  });

  await check('两步齐了：ready=true，没有下一步，标题是「可以开始了」', () => {
    const r = readiness({
      model: { hasKey: true, source: 'profile', model: 'grok-4' },
      bots: [{ id: 'b1', name: '助手' }], primaryBotId: 'b1', channels: {}
    });
    assert.strictEqual(r.ready, true);
    assert.strictEqual(r.next, null);
    assert.strictEqual(r.remaining, 0);
    assert.strictEqual(r.headline, '可以开始了');
    assert.strictEqual(r.progress, '两步都完成了');
  });

  await check('渠道是可选：没接渠道不算「还差一步」', () => {
    const r = readiness({
      model: { hasKey: true }, bots: [{ id: 'b1', name: '助手' }], primaryBotId: 'b1', channels: {}
    });
    const ch = step(r, 'channel');
    assert.strictEqual(ch.optional, true);
    assert.strictEqual(ch.done, false);
    assert.strictEqual(ch.action, null);
    assert.strictEqual(r.remaining, 0);
  });

  await check('接了渠道：说明里点名是哪一种，不写「若干渠道」', () => {
    const r = readiness({
      model: { hasKey: true }, bots: [{ id: 'b1', name: '助手' }],
      channels: { telegram: 1, webhook: 0 }
    });
    const ch = step(r, 'channel');
    assert.strictEqual(ch.done, true);
    assert.match(ch.detail, /Telegram/);
    assert.ok(!/群机器人/.test(ch.detail));
  });

  await check('建的机器人数量、名字都来自数据，不编造', () => {
    const r = readiness({
      model: { hasKey: true }, primaryBotId: 'b1',
      bots: [{ id: 'b1', name: '甲' }, { id: 'b2', name: '乙' }, { id: 'b3', name: '丙' }]
    });
    assert.match(step(r, 'bot').detail, /已有 3 个机器人/);
    assert.strictEqual(step(r, 'bot').action.label, '再建一个');
  });

  await check('残数据不崩：null / 字符串 / 数字 / 缺字段都当零机器人处理', () => {
    [undefined, null, 'x', 42, {}, { bots: 'x' }, { bots: [null, 3, {}] }].forEach((input) => {
      const r = readiness(input);
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.ready, false);
      assert.strictEqual(r.steps.length, 3);
      assert.strictEqual(r.next.id, 'model');
    });
  });

  await check('动作 id 是稳定契约（渲染层 switch 它，不解析文案）', () => {
    assert.strictEqual(ACTION_MODEL, 'open-model');
    assert.strictEqual(ACTION_BOT, 'create-bot');
    const r = readiness({ model: { hasKey: true }, bots: [{ id: 'b1', name: 'a' }] });
    assert.strictEqual(step(r, 'bot').action.id, ACTION_BOT);
  });

  await check('每一步只有 done 两种值，没有「大概完成」', () => {
    const r = readiness({
      model: { hasKey: true }, bots: [{ id: 'b1', name: 'a' }],
      channels: { telegram: 0, webhook: 2 }
    });
    r.steps.forEach((s) => assert.strictEqual(typeof s.done, 'boolean'));
    assert.strictEqual(step(r, 'channel').done, true);
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => {
    console.log(r.join('\n'));
    const fails = r.filter((x) => x.startsWith('FAIL'));
    console.log('\n' + (r.length - fails.length) + '/' + r.length + ' passed');
    if (fails.length) process.exit(1);
  });
}
