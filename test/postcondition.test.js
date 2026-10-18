/**
 * 完成条件（业务后置条件）测试。
 *
 * 盯的是一件真事：动作预算只能证明「画面变了」，证明不了「这单成了」。
 * 一个只会重复点击的模型，和一段真的提交成功的流程，在截图哈希上看不出区别。
 * 所以这里要证明三件事：
 *   1. 能核对的条件真的核对得出对错（文字、元素、地址、标题、画面变化）；
 *   2. 拿不到证据时说的是「没核对成」，而不是「通过」；
 *   3. 核对不通过时模型拿到的是「还差什么」，不是一句「已成功」。
 */
'use strict';

const assert = require('assert');
const postcondition = require('../src/postcondition');
const { runToolLoop } = require('../src/tools');

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function png(tag) {
  return 'data:image/png;base64,' + Buffer.concat([PNG_SIG, Buffer.from(String(tag).padEnd(24, '.'))]).toString('base64');
}

function callTool(name, args, id) {
  return { id: id || 'c_' + Math.random().toString(36).slice(2, 7), type: 'function', function: { name, arguments: JSON.stringify(args || {}) } };
}

function toolReply(calls) {
  return { message: { role: 'assistant', content: '', tool_calls: calls } };
}

function textReply(content) {
  return { message: { role: 'assistant', content: content || '明白' } };
}

function scripted(replies) {
  const seen = [];
  const fn = async (req) => {
    seen.push(req);
    if (!replies.length) throw new Error('脚本已经用完，模型不该再被调用');
    return replies.shift();
  };
  fn.seen = seen;
  return fn;
}

/** 页面证据替身：inspect 返回什么，核对就只看什么 */
function pageDeps(pages, log) {
  const queue = Array.isArray(pages) ? pages.slice() : [pages];
  return {
    screenInspect: async (botId, req) => {
      log.push({ botId, req });
      const page = queue.length > 1 ? queue.shift() : queue[0];
      return { ok: true, botId, ...page };
    },
    screenOpen: async () => ({ ok: true }),
    screenCapture: async (botId) => ({ ok: true, botId, dataUrl: png('frame') })
  };
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push('PASS | ' + name);
  } catch (e) {
    results.push('FAIL | ' + name + ' → ' + (e && e.message));
  }
}

async function run() {
  /* ------------------------- 条件收敛（写错了要说清） ------------------------- */

  await check('条件：一个字段都没写就报错，并列出可用字段', async () => {
    assert.throws(() => postcondition.normalize({}), /至少要给一个条件/);
    assert.throws(() => postcondition.normalize({ expect: 'ok' }), /不认识的条件字段：expect/);
  });

  await check('条件：空值视为没写这项，不视为「要求为空」', async () => {
    const spec = postcondition.normalize({ text: '提交成功', absent: '', selector: null, url: '' });
    assert.deepStrictEqual(spec.text, ['提交成功']);
    assert.strictEqual(spec.absent, undefined);
    assert.strictEqual(spec.selector, undefined);
  });

  await check('条件：正则写坏了当场报错，不留到核对时才炸', async () => {
    assert.throws(() => postcondition.normalize({ url: '(/order/[0-9]+' }), /不是合法的正则/);
  });

  await check('条件：文字项去重、限量，单项过长直接拒绝', async () => {
    const spec = postcondition.normalize({ text: ['已提交', '已提交', ' 已付款 '] });
    assert.deepStrictEqual(spec.text, ['已提交', '已付款']);
    assert.throws(() => postcondition.normalize({ text: 'x'.repeat(200) }), /太长/);
    assert.throws(() => postcondition.normalize({ text: Array.from({ length: 9 }, (_, i) => 't' + i) }), /最多 8 项/);
  });

  await check('条件：changed 只用来要求「确实变了」，写 false 属于误用', async () => {
    assert.strictEqual(postcondition.normalize({ changed: true }).changed, true);
    assert.throws(() => postcondition.normalize({ changed: false }), /只用来确认/);
  });

  await check('条件：人话清单与「要不要读文字」跟着字段走', async () => {
    const spec = postcondition.normalize({ text: '提交成功', selector: '#done' });
    assert.deepStrictEqual(postcondition.describe(spec), ['页面上出现「提交成功」', '元素 #done 存在且可见']);
    assert.strictEqual(postcondition.needsText(spec), true);
    assert.deepStrictEqual(postcondition.selectorsFor(spec), ['#done']);
    const dom = postcondition.normalize({ selector: '#a', hidden: '#b' });
    assert.strictEqual(postcondition.needsText(dom), false, '只查元素就不该顺手读整页文字');
    assert.deepStrictEqual(postcondition.selectorsFor(dom), ['#a', '#b']);
  });

  /* ---------------------------- 核对本身 ---------------------------- */

  await check('核对：文字都出现、地址对得上、元素可见 → 通过', async () => {
    const spec = postcondition.normalize({ url: '/order/done', text: ['提交成功', '订单号'], selector: '#receipt' });
    const verdict = postcondition.check(spec, {
      url: 'https://shop.example/order/done?id=1', title: '订单',
      text: '订单 已提交\n提交成功，订单号 20261018 ', truncated: false,
      elements: [{ selector: '#receipt', exists: true, visible: true, text: '电子回单' }],
      changed: true
    });
    assert.strictEqual(verdict.status, 'met');
    assert.strictEqual(verdict.ok, true);
    assert.strictEqual(verdict.results.length, 4, '地址 1 + 文字 2 + 元素 1');
    assert.ok(verdict.summary.includes('核对通过'));
  });

  await check('核对：多个条件是「同时成立」，一项不成立整体就不成立', async () => {
    const spec = postcondition.normalize({ text: ['提交成功', '订单号'] });
    const verdict = postcondition.check(spec, { text: '提交成功，正在处理', truncated: false });
    assert.strictEqual(verdict.status, 'unmet');
    assert.strictEqual(verdict.ok, false);
    assert.strictEqual(verdict.unmet.length, 1);
    assert.ok(verdict.unmet[0].detail.includes('没有「订单号」'));
  });

  await check('核对：不通过时带上页面开头，模型才知道现在到底是什么样', async () => {
    const spec = postcondition.normalize({ text: '提交成功' });
    const verdict = postcondition.check(spec, { text: '验证码错误，请重新输入', truncated: false });
    assert.strictEqual(verdict.status, 'unmet');
    assert.ok(verdict.summary.includes('验证码错误'), '要把页面上的真实文字带回去');
  });

  await check('核对：读不到页面文字时说「没核对成」，绝不说「页面上没有」', async () => {
    const spec = postcondition.normalize({ text: '提交成功' });
    const verdict = postcondition.check(spec, { text: null });
    assert.strictEqual(verdict.status, 'unverified');
    assert.strictEqual(verdict.ok, false);
    assert.strictEqual(verdict.unknown.length, 1);
    assert.ok(verdict.summary.includes('不等于成立'));
    assert.ok(!verdict.summary.includes('没有「提交成功」'), '看不到就不能断言不存在');
  });

  await check('核对：文字被截断时，找不到也不能断言不存在', async () => {
    const spec = postcondition.normalize({ text: '提交成功' });
    const verdict = postcondition.check(spec, { text: '很长的页面……', truncated: true });
    assert.strictEqual(verdict.status, 'unverified');
    assert.ok(verdict.unknown[0].detail.includes('截断'));
  });

  await check('核对：absent 命中就是没做成（报错字样还在页面上）', async () => {
    const spec = postcondition.normalize({ absent: ['验证码错误'] });
    assert.strictEqual(postcondition.check(spec, { text: '验证码错误', truncated: false }).status, 'unmet');
    assert.strictEqual(postcondition.check(spec, { text: '一切正常', truncated: false }).status, 'met');
    assert.strictEqual(postcondition.check(spec, { text: null }).status, 'unverified');
  });

  await check('核对：元素存在但不可见不算「做完了」', async () => {
    const spec = postcondition.normalize({ selector: '#toast' });
    const hidden = postcondition.check(spec, { elements: [{ selector: '#toast', exists: true, visible: false }] });
    assert.strictEqual(hidden.status, 'unmet');
    assert.ok(hidden.unmet[0].detail.includes('不可见'));
    assert.strictEqual(postcondition.check(spec, { elements: [] }).status, 'unverified', '没读到元素状态就别说它不存在');
  });

  await check('核对：hidden 用来确认弹层真的关掉了', async () => {
    const spec = postcondition.normalize({ hidden: '.modal' });
    assert.strictEqual(postcondition.check(spec, { elements: [{ selector: '.modal', exists: true, visible: true }] }).status, 'unmet');
    assert.strictEqual(postcondition.check(spec, { elements: [{ selector: '.modal', exists: true, visible: false }] }).status, 'met');
    assert.strictEqual(postcondition.check(spec, { elements: [{ selector: '.modal', exists: false, visible: false }] }).status, 'met');
  });

  await check('核对：标题与画面变化；没截到可比较的画面就说没核对成', async () => {
    const spec = postcondition.normalize({ title: '订单已提交', changed: true });
    assert.strictEqual(postcondition.check(spec, { title: '订单已提交 · 商城', changed: true }).status, 'met');
    assert.strictEqual(postcondition.check(spec, { title: '购物车', changed: true }).status, 'unmet');
    assert.strictEqual(postcondition.check(spec, { title: '订单已提交', changed: false }).status, 'unmet');
    assert.strictEqual(postcondition.check(spec, { title: '订单已提交', changed: null }).status, 'unverified');
  });

  await check('核对：一个不成立 + 一个没核对 → 整体是「不成立」（不是含糊的未核对）', async () => {
    const spec = postcondition.normalize({ text: '提交成功', selector: '#receipt' });
    const verdict = postcondition.check(spec, { text: '提交成功', elements: [] });
    assert.strictEqual(verdict.status, 'unverified');
    const mixed = postcondition.check(postcondition.normalize({ text: '提交成功', selector: '#receipt' }),
      { text: '验证码错误', elements: [] });
    assert.strictEqual(mixed.status, 'unmet', '有明确反证时不能被「没读到元素」稀释');
  });

  /* ------------------------ 接进工具循环之后的行为 ------------------------ */

  await check('工具：核对通过才返回成功，并把结论汇总给模型', async () => {
    const log = [];
    const callModel = scripted([
      toolReply([callTool('screen_expect', { botId: 'b1', text: '提交成功', url: '/done' })]),
      textReply('已提交，订单号 20261018。')
    ]);
    const res = await runToolLoop({ callModel, deps: pageDeps({ url: 'https://x.test/done', text: '提交成功', elements: [] }, log) });
    assert.strictEqual(res.stop, 'done');
    assert.strictEqual(res.postcondition.status, 'met');
    assert.ok(res.postcondition.summary.includes('核对通过'));
    const toolMessage = JSON.parse(res.messages.find((m) => m.role === 'tool').content);
    assert.strictEqual(toolMessage.ok, true);
  });

  await check('工具：核对不通过时模型拿到「还差什么」，本轮审计能查', async () => {
    const log = [];
    const events = [];
    const callModel = scripted([
      toolReply([callTool('screen_expect', { botId: 'b1', text: '提交成功' })]),
      textReply('还没提交成功。')
    ]);
    const res = await runToolLoop({
      callModel, deps: pageDeps({ url: 'https://x.test/cart', text: '购物车 3 件商品', elements: [] }, log),
      onEvent: (ev) => events.push(ev)
    });
    assert.strictEqual(res.postcondition.status, 'unmet');
    const toolMessage = JSON.parse(res.messages.find((m) => m.role === 'tool').content);
    assert.strictEqual(toolMessage.ok, false);
    assert.ok(toolMessage.error.includes('[POSTCONDITION_UNMET]'), '模型要能一眼认出这是「没做完」而不是普通报错');
    assert.ok(toolMessage.error.includes('提交成功'));
    const event = events.find((ev) => ev.type === 'postcondition');
    assert.ok(event, '核对结果要单独发一条事件');
    assert.ok(event.summary.startsWith('完成条件不成立'), '界面只读 summary，得是人话');
    assert.deepStrictEqual(event.expected, ['页面上出现「提交成功」']);
    assert.ok(event.failed[0].includes('购物车'), '审计里要留下当时的页面样子');
  });

  await check('工具：读不到页面就如实说没核对成，不当成功', async () => {
    const log = [];
    const callModel = scripted([
      toolReply([callTool('screen_expect', { botId: 'b1', text: '提交成功' })]),
      textReply('无法确认。')
    ]);
    const res = await runToolLoop({ callModel, deps: pageDeps({ url: 'https://x.test/cart', text: '', elements: [] }, log) });
    // text 是空字符串：能读到页面，但文字里没有那句话 → 这属于「不成立」，不是「没核对」
    assert.strictEqual(res.postcondition.status, 'unmet');

    const blind = await runToolLoop({
      callModel: scripted([toolReply([callTool('screen_expect', { botId: 'b1', text: '提交成功' })]), textReply('无法确认。')]),
      deps: { screenInspect: async (botId) => ({ ok: true, botId, url: 'https://x.test/cart', text: undefined, elements: [] }) }
    });
    assert.strictEqual(blind.postcondition.status, 'unverified');
    const toolMessage = JSON.parse(blind.messages.find((m) => m.role === 'tool').content);
    assert.ok(toolMessage.error.includes('[POSTCONDITION_UNVERIFIED]'));
    assert.ok(!toolMessage.error.includes('[POSTCONDITION_UNMET]'));
  });

  await check('工具：屏幕没启动时核对直接报底层原因，不编造核对结果', async () => {
    const callModel = scripted([
      toolReply([callTool('screen_expect', { botId: 'b1', text: '提交成功' })]),
      textReply('屏幕没开。')
    ]);
    const res = await runToolLoop({
      callModel,
      deps: { screenInspect: async () => ({ ok: false, code: 'SCREEN_NOT_RUNNING', message: '虚拟屏幕还没启动' }) }
    });
    assert.strictEqual(res.postcondition, null, '没核对过就不该有核对结论');
    const toolMessage = JSON.parse(res.messages.find((m) => m.role === 'tool').content);
    assert.ok(toolMessage.error.includes('虚拟屏幕还没启动'));
  });

  await check('工具：条件写错时是参数错，不会去读页面', async () => {
    const log = [];
    const callModel = scripted([
      toolReply([callTool('screen_expect', { botId: 'b1', text: '提交成功', expect: 'yes' })]),
      textReply('条件写错了。')
    ]);
    const res = await runToolLoop({ callModel, deps: pageDeps({ url: 'https://x.test/', text: '提交成功', elements: [] }, log) });
    assert.strictEqual(log.length, 0, '写错条件就不该去读页面');
    const toolMessage = JSON.parse(res.messages.find((m) => m.role === 'tool').content);
    // 结构校验先拦（多余字段），走到 normalize 再拦（文字太长/正则坏了）；两种都必须在读页面前失败。
    assert.ok(toolMessage.error.includes('expect'), '要指出是哪个字段写错了');
    const longNeedle = await runToolLoop({
      callModel: scripted([
        toolReply([callTool('screen_expect', { botId: 'b1', text: ['x'.repeat(200)] })]),
        textReply('条件写错了。')
      ]),
      deps: pageDeps({ url: 'https://x.test/', text: '提交成功', elements: [] }, log)
    });
    assert.strictEqual(log.length, 0);
    const second = JSON.parse(longNeedle.messages.find((m) => m.role === 'tool').content);
    assert.ok(second.error.includes('太长'));
  });

  await check('工具：changed 用的是本轮第一次看到的画面，不是「上一次动作」', async () => {
    // 开页 → 点一下（画面变）→ 核对「画面变过」应该成立：基准是本轮开始，不是上一步
    const callModel = scripted([
      toolReply([callTool('screen_open', { botId: 'b1', url: 'https://x.test/' })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 100, y: 100 })]),
      toolReply([callTool('screen_expect', { botId: 'b1', changed: true })]),
      textReply('完成。')
    ]);
    let shot = 0;
    const frames = [png('start'), png('after-click')];
    const deps = {
      screenOpen: async () => ({ ok: true }),
      screenAct: async () => ({ ok: true }),
      screenCapture: async (botId) => ({ ok: true, botId, dataUrl: frames[Math.min(shot++, frames.length - 1)] }),
      screenInspect: async (botId) => ({ ok: true, botId, url: 'https://x.test/', title: '页面', elements: [] })
    };
    const res = await runToolLoop({ callModel, deps, approve: async () => true, allowedTools: ['screen_open', 'screen_click', 'screen_expect'] });
    assert.strictEqual(res.postcondition.status, 'met');
  });

  await check('工具：只读核对不算动作，预算里不留它的痕', async () => {
    const callModel = scripted([
      toolReply([callTool('screen_expect', { botId: 'b1', text: '好' })]),
      textReply('好')
    ]);
    const res = await runToolLoop({ callModel, deps: pageDeps({ url: 'https://x.test/', text: '好', elements: [] }, []) });
    assert.strictEqual(res.budget.used, 0, '核对不能把动作预算吃掉');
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
