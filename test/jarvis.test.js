/**
 * 贾维斯形态测试。
 *
 * 盯的是「形态是不是真的」：一个只收侧栏的 CSS 不叫贾维斯，得有这四件事：
 *   1. 它跟主 bot 说话用的是**另一段对话**，写进去不会污染主对话，反之亦然；
 *   2. 人设、记忆、技能、文件还是同一个实体（换个入口不等于造一个新 bot）；
 *   3. 进出只认整句命令，不能把「怎么退出贾维斯」这种正常提问吞掉；
 *   4. 没有主 bot 时如实拒绝，不自己挑一个顶上。
 */
'use strict';

const assert = require('assert');
const jarvis = require('../src/jarvis');
const { mergeTaskResults } = require('../src/state');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push('PASS | ' + name);
  } catch (e) {
    results.push('FAIL | ' + name + ' → ' + (e && e.message));
  }
}

function bot(extra) {
  return Object.assign({
    id: 'bot_1',
    name: '主 bot',
    persona: '做事的人',
    files: [{ name: 'a.md', content: 'A' }],
    skills: [{ name: 's1', desc: 'd' }],
    memory: { profile: '用户在做一个开源项目', journal: [{ ts: 1, text: '定过版本口径' }] },
    messages: [{ role: 'user', text: '主对话里的一句话' }],
    summary: { text: '主对话摘要', upTo: 1 }
  }, extra || {});
}

async function run() {
  await check('老快照没有 jarvis 字段：补齐成空会话，不炸也不改主对话', async () => {
    const b = bot();
    jarvis.normalizeBot(b);
    assert.deepStrictEqual(b.jarvis.messages, []);
    assert.strictEqual(b.jarvis.summary, null);
    assert.strictEqual(typeof b.jarvis.createdAt, 'number');
    assert.deepStrictEqual(b.messages.map((m) => m.text), ['主对话里的一句话']);
  });

  await check('脏数据：jarvis 是字符串 / summary 缺 upTo 都要收拾干净', async () => {
    const b = bot({ jarvis: 'oops' });
    jarvis.normalizeBot(b);
    assert.ok(Array.isArray(b.jarvis.messages));
    const c = bot({ jarvis: { messages: 'no', summary: { text: '缺 upTo' } } });
    jarvis.normalizeBot(c);
    assert.deepStrictEqual(c.jarvis.messages, []);
    assert.strictEqual(c.jarvis.summary, null, '没有 upTo 的摘要不能用，否则折叠位置算不出来');
  });

  await check('两段对话互不污染：写贾维斯不动主对话', async () => {
    const b = bot();
    jarvis.normalizeBot(b);
    jarvis.threadOf(b, true).push({ role: 'user', text: '贾维斯里说的话' });
    assert.deepStrictEqual(b.messages.map((m) => m.text), ['主对话里的一句话']);
    assert.deepStrictEqual(b.jarvis.messages.map((m) => m.text), ['贾维斯里说的话']);
    jarvis.threadOf(b, false).push({ role: 'user', text: '主对话又一句' });
    assert.strictEqual(b.jarvis.messages.length, 1);
  });

  await check('上下文视图：换掉消息与摘要，人设/记忆/技能/文件仍然共用', async () => {
    const b = bot();
    jarvis.normalizeBot(b);
    b.jarvis.messages = [{ role: 'user', text: '贾维斯里的问题' }];
    b.jarvis.summary = { text: '贾维斯摘要', upTo: 1 };
    const main = jarvis.viewOf(b, false);
    const jv = jarvis.viewOf(b, true);
    assert.deepStrictEqual(main.messages.map((m) => m.text), ['主对话里的一句话']);
    assert.strictEqual(main.summary.text, '主对话摘要');
    assert.deepStrictEqual(jv.messages.map((m) => m.text), ['贾维斯里的问题']);
    assert.strictEqual(jv.summary.text, '贾维斯摘要');
    assert.strictEqual(jv.persona, b.persona);
    assert.deepStrictEqual(jv.memory, b.memory);
    assert.deepStrictEqual(jv.files, b.files);
    assert.deepStrictEqual(jv.skills, b.skills);
    assert.strictEqual(b.messages.length, 1, '组装视图不能改落盘对象');
  });

  await check('退出只认整句；句子里带「退出贾维斯」的提问照常发出去', async () => {
    ['退出贾维斯', '退出贾维斯。', '关闭贾维斯', 'EXIT JARVIS', 'exit jarvis!'].forEach((t) => {
      assert.strictEqual(jarvis.command(t), 'exit', t + ' 应该能退出');
    });
    ['怎么退出贾维斯？', '解释一下退出贾维斯的逻辑', '我不想退出贾维斯', '帮我写一句「退出贾维斯」的提示语', '', '   '].forEach((t) => {
      assert.strictEqual(jarvis.command(t), '', JSON.stringify(t) + ' 不该被当成命令');
    });
  });

  await check('展开工作区也是一句人话命令，但「打开文件」不算', async () => {
    assert.strictEqual(jarvis.command('展开工作区'), 'workspace');
    assert.strictEqual(jarvis.command('看看你在干什么'), 'workspace');
    assert.strictEqual(jarvis.command('打开文件'), '');
  });

  await check('状态行只说知道的事：待命 / 思考中 / 正在说 / 在干什么 / 等授权 / 没成', async () => {
    assert.deepStrictEqual(jarvis.status({ active: false }).key, 'off');
    assert.strictEqual(jarvis.status({ active: true }).label, '待命');
    assert.strictEqual(jarvis.status({ active: true, pending: {} }).label, '思考中');
    assert.strictEqual(jarvis.status({ active: true, pending: { text: '半' } }).label, '正在说');
    assert.strictEqual(jarvis.status({ active: true, pending: { text: '半', statusText: '在点结算按钮' } }).label, '在点结算按钮');
    assert.strictEqual(jarvis.status({ active: true, approval: true, pending: { text: '半' } }).key, 'waiting');
    assert.strictEqual(jarvis.status({ active: true, failed: true }).key, 'failed');
    assert.strictEqual(jarvis.status({ active: true, failed: true, pending: {} }).key, 'thinking', '正在跑就不该报上一次的失败');
  });

  await check('没有主 bot 就如实拒绝：不自己挑一个顶上', async () => {
    assert.strictEqual(jarvis.canEnter({ bots: [], primaryBotId: '' }).ok, false);
    const noPrimary = jarvis.canEnter({ bots: [{ id: 'a' }, { id: 'b' }], primaryBotId: '' });
    assert.strictEqual(noPrimary.ok, false);
    assert.ok(/主 bot/.test(noPrimary.message));
    const ok = jarvis.canEnter({ bots: [{ id: 'a' }, { id: 'b' }], primaryBotId: 'b' });
    assert.deepStrictEqual(ok, { ok: true, botId: 'b', message: '' });
  });

  await check('模式只认显式 true：脏数据一律当没进贾维斯', async () => {
    assert.deepStrictEqual(jarvis.normalizeMode(undefined), { active: false });
    assert.deepStrictEqual(jarvis.normalizeMode({ active: 'true' }), { active: false });
    assert.deepStrictEqual(jarvis.normalizeMode({ active: 1 }), { active: false });
    assert.deepStrictEqual(jarvis.normalizeMode({ active: true }), { active: true });
  });

  await check('主进程写的工具轮次结果落在贾维斯段：陈旧界面保存不吞掉它，也不串到主对话', async () => {
    const incoming = {
      bots: [{
        id: 'bot_1',
        messages: [{ id: 'm_ui', text: '界面上的一句' }],
        jarvis: { messages: [{ id: 'm_jv_ui', text: '贾维斯里的一句' }] }
      }]
    };
    const current = {
      bots: [{
        id: 'bot_1',
        messages: [{ id: 'm_task', kind: 'task', text: '派单结果' }],
        jarvis: { messages: [{ id: 'msg_tool_st1', kind: 'tool-run', text: '工具轮次结果' }] }
      }]
    };
    const merged = mergeTaskResults(incoming, current);
    assert.deepStrictEqual(merged.bots[0].messages.map((m) => m.id), ['m_ui', 'm_task']);
    assert.deepStrictEqual(merged.bots[0].jarvis.messages.map((m) => m.id), ['m_jv_ui', 'msg_tool_st1'],
      '贾维斯那段也要合并，否则主进程写完被界面快照回存时丢掉');
    assert.strictEqual(incoming.bots[0].jarvis.messages.length, 1, '不能改传入快照');
    const twice = mergeTaskResults(merged, current);
    assert.deepStrictEqual(twice, merged, '连续合并不重复');
  });

  await check('界面完全没有贾维斯段时，主进程那段不会被丢（回到旧版再升级也一样）', async () => {
    const incoming = { bots: [{ id: 'bot_1', messages: [] }] };
    const current = { bots: [{ id: 'bot_1', messages: [], jarvis: { messages: [{ id: 'msg_tool_st9', kind: 'tool-run', text: '旧结果' }] } }] };
    const merged = mergeTaskResults(incoming, current);
    assert.deepStrictEqual(merged.bots[0].jarvis.messages.map((m) => m.id), ['msg_tool_st9']);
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
  }).catch((e) => { console.error(e); process.exit(2); });
}
