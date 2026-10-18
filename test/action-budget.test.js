/**
 * 结构化动作预算测试。
 *
 * 这个套件盯的是一件真事：0.0.3/0.0.4 的真实视觉矩阵里，Qwen 在一张**已经点过**的
 * 画面上又点了同一个坐标（目标 2 次、预期 1 次），套件因此 FAILED 7/8。提示词里写
 * 「看清楚再点」不管用，所以这里要证明闸门在**执行前**就挡住了，而且理由可查。
 *
 * 两条边界要同时成立：
 *   1. 该拦的拦得住（重复同一点击、点了没反应还继续点、动作总量超限）；
 *   2. 正常操作不被误伤（滚动能连滚、不同目标各算一次、写明理由可以越界一次）。
 */
'use strict';

const assert = require('assert');
const { createActionBudget, DEFAULTS } = require('../src/action-budget');
const { runToolLoop } = require('../src/tools');

/* ---------------------------- 假件 ---------------------------- */

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** 造一张「看起来不同」的截图：观测层只校验 PNG 头，其余字节用来区分帧 */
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

/** 每次截图换一帧；frames 传数组则按顺序取，取完停在最后一帧 */
function screenDeps(frames, log) {
  let i = 0;
  return {
    screenAct: async (botId, action) => {
      log.push({ botId, action });
      return { ok: true };
    },
    screenCapture: async (botId) => {
      const frame = frames[Math.min(i++, frames.length - 1)];
      return { ok: true, botId, dataUrl: frame };
    }
  };
}

async function run() {
  const results = [];
  async function check(name, fn) {
    try {
      await fn();
      results.push('PASS | ' + name);
    } catch (e) {
      results.push('FAIL | ' + name + ' → ' + (e && e.message));
    }
  }

  /* ---------------------------- 记账本身 ---------------------------- */

  await check('预算：同一动作第一次放行，第二次在执行前被拦下并给出可执行的改法', async () => {
    const b = createActionBudget();
    const first = b.check('click', 'screen_click:{"x":320,"y":180}', { label: '点击 (320, 180)' });
    assert.strictEqual(first.ok, true);
    b.record('click', 'screen_click:{"x":320,"y":180}', { label: '点击 (320, 180)', changed: true });
    const second = b.check('click', 'screen_click:{"x":320,"y":180}', { label: '点击 (320, 180)' });
    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.code, 'ACTION_BUDGET');
    assert.ok(second.message.includes('点击 (320, 180)'), '提示要说清是哪个动作');
    assert.ok(/because/.test(second.message), '要告诉模型怎么越界');
    assert.ok(!second.fatal, '单点预算不该直接终止整个任务');
  });

  await check('预算：不同参数是不同动作，各自算一次', async () => {
    const b = createActionBudget();
    b.record('click', 'a', { label: '点击 (1, 2)', changed: true });
    assert.strictEqual(b.check('click', 'a').ok, false);
    assert.strictEqual(b.check('click', 'b').ok, true);
    assert.strictEqual(b.check('scroll', 'a').ok, true, '不同类别互不影响');
  });

  await check('预算：滚动默认能连做 6 次，第 7 次才拦（不误伤正常操作）', async () => {
    const b = createActionBudget();
    for (let n = 1; n <= DEFAULTS.scroll; n++) {
      assert.strictEqual(b.check('scroll', 'down').ok, true, '第 ' + n + ' 次应放行');
      b.record('scroll', 'down', { changed: true });
    }
    const blocked = b.check('scroll', 'down');
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'ACTION_BUDGET');
  });

  await check('预算：画面没变化的动作算空转，重复上限比正常上限更紧', async () => {
    const b = createActionBudget();
    b.record('scroll', 'down', { changed: false });
    const next = b.check('scroll', 'down');
    assert.strictEqual(next.ok, false);
    assert.strictEqual(next.code, 'ACTION_NO_EFFECT', '滚动只剩 5 次也照样拦：因为点了没反应');
    assert.ok(next.message.includes('没有任何变化'));
    assert.ok(/截图/.test(next.message), '要引导先观察再决定');
  });

  await check('预算：写明理由可以越界一次，但要重新给理由，并且被记账', async () => {
    const b = createActionBudget();
    b.record('click', 'p', { label: '点击 (10, 20)', changed: true });
    const escalated = b.check('click', 'p', { label: '点击 (10, 20)', because: '弹窗挡住了目标，先关掉再点' });
    assert.strictEqual(escalated.ok, true);
    assert.strictEqual(escalated.escalated, true);
    b.record('click', 'p', { label: '点击 (10, 20)', changed: true });
    assert.strictEqual(b.check('click', 'p').ok, false, '越界之后照样按规矩来');
    assert.strictEqual(b.snapshot().actions[0].escalated, 1, '越界次数要能查');
  });

  await check('预算：糊弄的理由不算理由（太短就拒绝）', async () => {
    const b = createActionBudget();
    b.record('type', 'q', { changed: true });
    assert.strictEqual(b.check('type', 'q', { because: '嗯' }).ok, false);
    assert.strictEqual(b.check('type', 'q', { because: '   ' }).ok, false);
    assert.strictEqual(b.check('type', 'q', { because: '页面还没加载完' }).ok, true);
  });

  await check('预算：动作总量上限是硬停，单点预算只是拦一次', async () => {
    const b = createActionBudget({ total: 2 });
    b.record('click', 'a', { changed: true });
    b.record('click', 'b', { changed: true });
    const third = b.check('click', 'c', { because: '页面还没加载完' });
    assert.strictEqual(third.ok, false);
    assert.strictEqual(third.code, 'ACTION_TOTAL_BUDGET');
    assert.strictEqual(third.fatal, true, '总量超限要能终止整个任务，不能靠模型自觉');
  });

  await check('预算：审计快照只留标签与计数，不留参数原文', async () => {
    const b = createActionBudget();
    b.record('type', 'screen_type:{"text":"我的身份证号 110101199001011234"}', { label: '输入文字', changed: true });
    const snap = b.snapshot();
    assert.strictEqual(snap.actions.length, 1);
    assert.strictEqual(snap.actions[0].label, '输入文字');
    assert.ok(!JSON.stringify(snap).includes('110101'), '账单不能把输入内容抄一份');
    assert.strictEqual(snap.actions[0].id.length, 10);
  });

  /* ---------------------------- 接进工具循环 ---------------------------- */

  await check('循环：真实失败形态复现 —— 看到新画面后又点同一个坐标，第二次被拦', async () => {
    const log = [], events = [];
    const model = scripted([
      toolReply([callTool('screen_click', { botId: 'b1', x: 320, y: 180 })]),
      // 模型已经拿到了「点完之后」的新画面，却又请求同一个坐标 —— 这就是 Qwen 的那一次。
      toolReply([callTool('screen_click', { botId: 'b1', x: 320, y: 180 })]),
      textReply('这一步已经点过了，页面没有变化。')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '点开登录' }], callModel: model, approve: async () => true,
      onEvent: (e) => events.push(e), deps: screenDeps([png('one'), png('two'), png('three')], log)
    });
    assert.strictEqual(log.length, 1, '同一个坐标只该真的点一次');
    assert.deepStrictEqual(res.calls.map((c) => c.code), ['', 'ACTION_BUDGET']);
    assert.ok(res.messages.find((m) => m.role === 'tool' && m.content.includes('ACTION_BUDGET') || (m.role === 'tool' && m.content.includes('已经做过'))), '提示要回灌给模型');
    assert.strictEqual(res.stop, 'done', '拦一次不等于终止任务，模型要能自己收尾');
    assert.strictEqual(res.budget.actions[0].used, 1);
  });

  await check('循环：点了画面没反应，第三次同向滚动前会先要求去看一眼', async () => {
    const log = [];
    const still = png('still');
    const model = scripted([
      toolReply([callTool('screen_scroll', { botId: 'b1', dy: 400 })]),
      toolReply([callTool('screen_scroll', { botId: 'b1', dy: 400 })]),
      toolReply([callTool('screen_scroll', { botId: 'b1', dy: 400 })]),
      textReply('页面没动，可能需要先加载。')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '往下翻' }], callModel: model, approve: async () => true,
      deps: screenDeps([still], log)
    });
    assert.strictEqual(log.length, 2, '滚动上限是 6，这里靠的是「画面没变」而不是次数');
    assert.deepStrictEqual(res.calls.map((c) => c.code), ['', '', 'ACTION_NO_EFFECT']);
  });

  await check('循环：滚动每次都有新画面时不被误伤', async () => {
    const log = [];
    const model = scripted([
      toolReply([callTool('screen_scroll', { botId: 'b1', dy: 600 })]),
      toolReply([callTool('screen_scroll', { botId: 'b1', dy: 600 })]),
      toolReply([callTool('screen_scroll', { botId: 'b1', dy: 600 })]),
      textReply('到底了')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '滚三次' }], callModel: model, approve: async () => true,
      deps: screenDeps([png('s1'), png('s2'), png('s3'), png('s4')], log)
    });
    assert.strictEqual(log.length, 3);
    assert.deepStrictEqual(res.calls.map((c) => c.code), ['', '', '']);
  });

  await check('循环：写明理由的越界会执行，并且留下可查的记录（不静默放行）', async () => {
    const log = [], events = [];
    const model = scripted([
      toolReply([callTool('screen_click', { botId: 'b1', x: 640, y: 400 })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 640, y: 400, because: '确认框刚弹出来，同一位置是「确定」' })]),
      textReply('已确认')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '确认删除' }], callModel: model, approve: async () => true,
      onEvent: (e) => events.push(e), deps: screenDeps([png('a'), png('b'), png('c')], log)
    });
    assert.strictEqual(log.length, 2, '给了理由就执行');
    const escalated = events.filter((e) => e.type === 'budget' && e.escalated);
    assert.strictEqual(escalated.length, 1);
    assert.ok(escalated[0].reason.includes('确认框'));
    assert.strictEqual(res.budget.actions[0].escalated, 1);
  });

  await check('循环：动作总量超限直接收工，不再往下做', async () => {
    const log = [];
    const model = scripted([
      toolReply([callTool('screen_click', { botId: 'b1', x: 1, y: 1 })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 2, y: 2 })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 3, y: 3 })]),
      textReply('不该走到这里')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '乱点' }], callModel: model, approve: async () => true,
      actionBudget: { total: 2 }, deps: screenDeps([png('1'), png('2'), png('3')], log)
    });
    assert.strictEqual(log.length, 2);
    assert.strictEqual(res.stop, 'action-budget');
    assert.strictEqual(res.calls.at(-1).code, 'ACTION_TOTAL_BUDGET');
    assert.strictEqual(model.seen.length, 3, '超限后不该再叫模型');
  });

  await check('循环：输入正文不进事件、不进账单，预算只认「输入文字」这一类', async () => {
    const log = [], events = [];
    const model = scripted([
      toolReply([callTool('screen_type', { botId: 'b1', text: 'my-private-passphrase' })]),
      toolReply([callTool('screen_type', { botId: 'b1', text: 'my-private-passphrase' })]),
      textReply('输入过了')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '填表' }], callModel: model, approve: async () => true,
      onEvent: (e) => events.push(e), deps: screenDeps([png('t1'), png('t2')], log)
    });
    assert.strictEqual(log.length, 1, '同一段文字不重复输入');
    assert.ok(!JSON.stringify(events).includes('my-private-passphrase'), '事件里不能出现输入正文');
    assert.ok(!JSON.stringify(res.budget).includes('my-private-passphrase'));
    assert.strictEqual(res.budget.actions[0].label, '输入文字');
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
