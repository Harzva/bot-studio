/**
 * 诚实降级的话术口径（纯函数）。
 *
 * 盯的是「别把没做的事说成做了」：
 *   1. 三种缺失各有一句回复，且点名缺什么（哪个配置 / 哪个执行器 / 哪个渠道）；
 *   2. 每条都给一步能立刻做的动作，不写教程；
 *   3. 一条都不许出现「已派单 / 已完成 / 已接入 / 已发送」这类假成功措辞；
 *   4. 环境没缺东西时返回 null —— 不拿一段「降级话」冒充正常回复。
 */
'use strict';

const assert = require('assert');
const dg = require('../src/degradation');

const bare = {
  botName: '我的 OpenBot',
  providerLabel: '默认模型',
  model: 'grok-4',
  hasModelKey: false,
  agent: null,
  installedAgents: [],
  channels: { telegram: false, webhook: false }
};

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('三样都缺时，三种回复都出得来', () => {
    const r = dg.report(bare);
    assert.equal(r.ready, false);
    assert.equal(r.gaps.length, 3);
    assert.deepEqual(r.gaps.map((g) => g.kind), ['model', 'executor', 'channel']);
    assert.ok(r.replies.model && r.replies.executor && r.replies.channel);
  });

  await check('缺模型的回复点名了配置文件与下一步', () => {
    const text = dg.reply(dg.KINDS.MODEL, bare);
    assert.ok(text.includes('「默认模型」'), '要点名是哪个模型配置');
    assert.ok(text.includes('API Key'), '要点名缺的是 Key');
    assert.ok(text.includes('设置 → 模型'), '要给一步具体动作');
    assert.ok(text.includes('不会生成模拟回复'), '要说明不会假装');
  });

  await check('绑了执行器但它没装：回复点名执行器与它的可执行文件', () => {
    const facts = {
      ...bare,
      agent: { id: 'codex', name: 'Codex', bin: 'codex', installed: false },
      installedAgents: [{ id: 'claude', name: 'Claude Code' }]
    };
    const text = dg.reply(dg.KINDS.EXECUTOR, facts);
    assert.ok(text.includes('派不出去'));
    assert.ok(text.includes('「Codex」'));
    assert.ok(text.includes('codex'), '要说清 PATH 里找的是哪个命令');
    assert.ok(text.includes('Claude Code'), '要告诉他现在装好了哪个');
    assert.ok(text.includes('没有派单'), '要说清这轮压根没派');
  });

  await check('一个执行器都没有时说「一个都没有」，不编名字', () => {
    const text = dg.reply(dg.KINDS.EXECUTOR, bare);
    assert.ok(text.includes('没有可用的执行器'));
    assert.ok(text.includes('设置 → 智能体'));
    assert.ok(!text.includes('Codex 已经'), '不许假装某个执行器可用');
  });

  await check('缺渠道的回复说清外发没发生', () => {
    const text = dg.reply(dg.KINDS.CHANNEL, { ...bare, hasModelKey: true });
    assert.ok(text.includes('没有绑渠道'));
    assert.ok(text.includes('群机器人'));
    assert.ok(text.includes('外面不会有任何人收到'), '不许暗示消息已经发出去了');
  });

  await check('环境是好的就不冒充降级（返回 null）', () => {
    const good = {
      ...bare,
      hasModelKey: true,
      agent: { id: 'codex', name: 'Codex', bin: 'codex', installed: true },
      installedAgents: [{ id: 'codex', name: 'Codex' }],
      channels: { telegram: true, webhook: false }
    };
    assert.equal(dg.report(good).ready, true);
    assert.equal(dg.reply(dg.KINDS.MODEL, good), null);
    assert.equal(dg.reply(dg.KINDS.EXECUTOR, good), null);
    assert.equal(dg.reply(dg.KINDS.CHANNEL, good), null);
  });

  await check('三条回复都不含假成功措辞', () => {
    const cases = [
      { facts: bare, kind: dg.KINDS.MODEL },
      { facts: bare, kind: dg.KINDS.EXECUTOR },
      { facts: { ...bare, agent: { id: 'codex', name: 'Codex', bin: 'codex', installed: false } }, kind: dg.KINDS.EXECUTOR },
      { facts: { ...bare, hasModelKey: true }, kind: dg.KINDS.CHANNEL }
    ];
    for (const c of cases) {
      const text = dg.reply(c.kind, c.facts);
      assert.ok(text, '这条应当有回复：' + c.kind);
      assert.deepEqual(dg.hasFakeSuccess(text), [], c.kind + ' 出现假成功措辞：' + dg.hasFakeSuccess(text).join(','));
    }
  });

  await check('没传事实时按「什么都不知道」处理，而不是按「都好」', () => {
    const r = dg.report(undefined);
    assert.equal(r.ready, false);
    assert.equal(r.facts.botName, '这个机器人');
    assert.equal(r.facts.hasModelKey, false);
    assert.equal(r.gaps.length, 3);
  });

  await check('installed 只认 true：字符串 / 1 都不算装好', () => {
    const f = dg.normalize({ agent: { id: 'codex', name: 'Codex', installed: 'true' } });
    assert.equal(f.agent.installed, false);
    const g = dg.normalize({ agent: { id: 'codex', name: 'Codex', installed: 1 } });
    assert.equal(g.agent.installed, false);
  });

  await check('一个渠道就算接上了：只有 Telegram 时不报「没有绑渠道」', () => {
    const facts = { ...bare, hasModelKey: true, channels: { telegram: true, webhook: false } };
    assert.equal(dg.reply(dg.KINDS.CHANNEL, facts), null);
    const f2 = { ...facts, channels: { telegram: false, webhook: true } };
    assert.equal(dg.reply(dg.KINDS.CHANNEL, f2), null);
  });

  await check('明确要往外发的这句话才认出来', () => {
    ['把结论发到群里', '推到企业微信', '通知到飞书群', '同步到 Telegram', '转发给我钉钉群'].forEach((t) => {
      assert.equal(dg.detectIntent(t), 'channel', t);
    });
  });

  await check('只是提到群/平台、没要求外发时不介入', () => {
    ['群里讨论过这个功能吗', '总结一下我们刚才的对话', '企业微信这个产品怎么做的', ''].forEach((t) => {
      assert.equal(dg.detectIntent(t), null, t);
    });
  });

  await check('lastUserText 只取最后一句用户话，多模态只认 text 段', () => {
    const msgs = [
      { role: 'user', content: '第一句' },
      { role: 'bot', content: '上一轮回答' },
      { role: 'user', content: [{ type: 'text', text: '把结果发到群里' }, { type: 'image', data: 'x' }] }
    ];
    assert.equal(dg.lastUserText(msgs), '把结果发到群里');
    assert.equal(dg.lastUserText([]), '');
    assert.equal(dg.lastUserText(null), '');
  });

  return results;
}

module.exports = { run };
