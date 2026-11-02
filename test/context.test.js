/** 四层上下文组装单元测试 */
'use strict';

const assert = require('assert');
const ctx = require('../src/context');

function bot(over) {
  return Object.assign({
    persona: '你是一个简洁直接的助手。',
    skills: [],
    memory: { profile: '', journal: [] },
    summary: null,
    messages: [],
    files: []
  }, over || {});
}

function msgs(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ role: i % 2 === 0 ? 'user' : 'bot', text: '第' + i + '条消息内容' });
  }
  return out;
}

function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  check('空对话也能组装出 system', () => {
    const r = ctx.assemble(bot());
    assert.strictEqual(r.messages.length, 1);
    assert.strictEqual(r.messages[0].role, 'system');
    assert.ok(r.messages[0].content.indexOf('简洁') >= 0);
  });

  check('没写人设时给默认兜底，不留空 system', () => {
    const r = ctx.assemble(bot({ persona: '' }));
    assert.ok(r.messages[0].content.length > 5);
  });

  check('自定义人格也携带紧凑回复默认，不修改详细格式要求或原始代码', () => {
    const b = bot({ persona: '你是严谨的代码审阅者。', messages: [
      { role: 'user', text: '请详细解释，保留代码原文：\n\n```js\nconst text = "A  B";\n\nconsole.log(text);\n```' }
    ] });
    const original = JSON.stringify(b);
    const r = ctx.assemble(b);
    assert.ok(r.messages[0].content.includes(b.persona));
    assert.ok(r.messages[0].content.includes(ctx.RESPONSE_STYLE));
    assert.ok(/用户明确要求详细内容/.test(ctx.RESPONSE_STYLE));
    assert.strictEqual(r.messages.at(-1).content, b.messages[0].text);
    assert.strictEqual(JSON.stringify(b), original);
    const style = r.layers.find(l => l.key === 'responseStyle');
    assert.strictEqual(style.chars, ctx.RESPONSE_STYLE.length);
  });

  check('技能卡进系统提示词', () => {
    const r = ctx.assemble(bot({ skills: [{ name: '查天气', desc: '查实时天气' }] }));
    assert.ok(/查天气/.test(r.messages[0].content));
    assert.ok(/查实时天气/.test(r.messages[0].content));
  });

  check('记忆层：profile 与 journal 都进上下文', () => {
    const r = ctx.assemble(bot({
      memory: {
        profile: '用户是产品负责人，偏好直接回答。',
        journal: [{ id: 'j1', ts: Date.now(), text: '确认左侧只放机器人' }]
      }
    }));
    const sys = r.messages[0].content;
    assert.ok(/产品负责人/.test(sys));
    assert.ok(/左侧只放机器人/.test(sys));
  });

  check('journal 有条数上限（不让记忆无限膨胀）', () => {
    const journal = [];
    for (let i = 0; i < 20; i++) journal.push({ id: 'j' + i, ts: Date.now(), text: '事件' + i });
    const r = ctx.assemble(bot({ memory: { profile: '', journal } }));
    assert.ok(r.messages[0].content.indexOf('事件19') >= 0, '保留最新');
    assert.ok(r.messages[0].content.indexOf('事件0') < 0, '最旧的被裁掉');
  });

  check('滚动窗口：30 条只留最近 12 条原文', () => {
    const r = ctx.assemble(bot({ messages: msgs(30) }));
    assert.strictEqual(r.stats.kept, 12);
    assert.strictEqual(r.stats.folded, 18);
    assert.strictEqual(r.stats.total, 30);
  });

  check('折叠部分必须有压缩层兜住（不丢上下文）', () => {
    const r = ctx.assemble(bot({ messages: msgs(30) }));
    assert.ok(r.stats.needsSummary);
    assert.ok(r.layers.some((l) => l.key === 'digest'));
    const digestMsg = r.messages.find((m) => /更早对话要点/.test(m.content));
    assert.ok(digestMsg && digestMsg.content.length > 20);
  });

  check('摘要已覆盖的部分不再重复注入 digest', () => {
    const b = bot({ messages: msgs(40), summary: { text: '用户在做开源机器人项目。', upTo: 28 } });
    const r = ctx.assemble(b);
    assert.ok(r.stats.covered === 28, 'covered=' + r.stats.covered);
    assert.ok(r.messages.some((m) => /用户在做开源机器人项目/.test(m.content)));
    assert.ok(!r.stats.needsSummary, '20 条折叠里 28 已覆盖，剩 0 条待摘要');
  });

  check('最近原文按原顺序，最后一条是用户最新消息', () => {
    const list = [];
    for (let i = 0; i < 6; i++) list.push({ role: i % 2 === 0 ? 'user' : 'bot', text: 'm' + i });
    list.push({ role: 'user', text: '最后这句' });
    const r = ctx.assemble(bot({ messages: list }));
    assert.strictEqual(r.messages[r.messages.length - 1].content, '最后这句');
    assert.strictEqual(r.messages[r.messages.length - 1].role, 'user');
  });

  check('bot 角色映射成 assistant', () => {
    const r = ctx.assemble(bot({ messages: [{ role: 'user', text: 'a' }, { role: 'bot', text: 'b' }] }));
    assert.strictEqual(r.messages[1].role, 'user');
    assert.strictEqual(r.messages[2].role, 'assistant');
  });

  check('按需再读：@文件 命中才注入内容', () => {
    const b = bot({
      files: [{ id: 'f1', name: '产品定位.md', content: '左侧只管理机器人。' }],
      messages: [{ role: 'user', text: '@产品定位.md 里面写了什么' }]
    });
    const r = ctx.assemble(b);
    assert.strictEqual(r.stats.files, 1);
    assert.ok(r.messages.some((m) => /左侧只管理机器人/.test(m.content)));
    assert.ok(r.layers.some((l) => l.key === 'files'));
  });

  check('没提到文件就不注入（不白烧 token）', () => {
    const b = bot({
      files: [{ id: 'f1', name: '产品定位.md', content: '不该出现的内容' }],
      messages: [{ role: 'user', text: '今天天气怎么样' }]
    });
    const r = ctx.assemble(b);
    assert.strictEqual(r.stats.files, 0);
    assert.ok(!r.messages.some((m) => /不该出现的内容/.test(m.content)));
  });

  check('文件内容超长会截断', () => {
    const b = bot({
      files: [{ id: 'f1', name: 'big.md', content: 'x'.repeat(9000) }],
      messages: [{ role: 'user', text: '看下 big.md' }]
    });
    const r = ctx.assemble(b);
    const m = r.messages.find((x) => /big\.md/.test(x.content));
    assert.ok(m.content.length < 2500, '实际 ' + m.content.length);
    assert.ok(/已截断/.test(m.content));
  });

  check('token 估算：中文按字、英文按字符折算', () => {
    assert.ok(ctx.estTokens('中文五个字') >= 5);
    assert.ok(ctx.estTokens('abcdefgh') < 5);
    assert.strictEqual(ctx.estTokens(''), 0);
  });

  check('统计口径自洽：kept + folded = total', () => {
    const r = ctx.assemble(bot({ messages: msgs(17) }));
    assert.strictEqual(r.stats.kept + r.stats.folded, r.stats.total);
  });

  check('超长单条消息也受字符预算约束', () => {
    const list = [];
    for (let i = 0; i < 6; i++) list.push({ role: i % 2 ? 'bot' : 'user', text: 'y'.repeat(5000) });
    const r = ctx.assemble(bot({ messages: list }), { charBudget: 6000 });
    assert.ok(r.stats.kept <= 2, 'kept=' + r.stats.kept);
    assert.ok(r.stats.chars < 12000);
  });

  check('四层分别可见：人设 / 技能 / 记忆 / 原文', () => {
    const r = ctx.assemble(bot({
      skills: [{ name: '查天气' }],
      memory: { profile: '偏好直接', journal: [] },
      messages: [{ role: 'user', text: 'hi' }]
    }));
    const keys = r.layers.map((l) => l.key);
    ['persona', 'skills', 'memory', 'recent'].forEach((k) => {
      assert.ok(keys.indexOf(k) >= 0, '缺少层 ' + k + '，实际 ' + keys.join(','));
    });
  });

  check('记忆为空时仍保留记忆层占位（提示去补）', () => {
    const r = ctx.assemble(bot({ memory: { profile: '', journal: [] } }));
    const m = r.layers.find((l) => l.key === 'memory');
    assert.ok(m, '应该有记忆层');
    assert.strictEqual(m.chars, 0);
    assert.ok(r.messages[0].content.indexOf('长期记忆') < 0, '空记忆不该往 system 里塞空标题');
  });

  check('记忆为空不影响 system 的整洁（无空段落）', () => {
    const r = ctx.assemble(bot({ memory: { profile: '', journal: [] } }));
    assert.ok(!/\n\n\n/.test(r.messages[0].content));
  });

  return results;
}

module.exports = { run };
