/**
 * 派单推送（派单结束 → 群机器人）的纯逻辑。
 *
 * 这一层最容易错的三件事，正好就是这里的断言重点：
 *   1. 冷启动会把上次的终态任务重新回写会话，**不能顺手再推一遍**（判重靠 tasks.json 里的印记）；
 *   2. 群里那条消息要短：结论取「## 结论」段，不整篇倒进去（企业微信单条 2048 字节）；
 *   3. 推失败不能影响「任务已完成」，也不能把失败藏掉（要有原因，下次能重试）。
 */
'use strict';

const assert = require('assert');
const push = require('../src/task-push');
const tasksLib = require('../src/tasks');

function task(patch) {
  return Object.assign(tasksLib.newTask({ botId: 'bot_a', agentId: 'codex', agentName: 'Codex CLI', title: '整理会议纪要' }), patch);
}

function hook(patch) {
  // decide 现在吃的是 push-route 的解析结果（一条派单只对应一个出口）
  return Object.assign({ channel: 'webhook', target: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc', label: '值班群', reason: '' }, patch || {});
}

async function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  /* ---------- 该不该推 ---------- */

  check('完成的派单要推；没配出口、出口关了、还没结束都不推，且原因各不相同', () => {
    const done = task({ status: 'done', output: '做完了' });
    assert.equal(push.decide(done, hook()).push, true);
    assert.equal(push.decide(done, null).reason, 'no-target');
    assert.equal(push.decide(done, { channel: '', reason: 'no-target' }).reason, 'no-target');
    assert.equal(push.decide(done, { channel: '', reason: 'off' }).reason, 'off');
    assert.equal(push.decide(done, { channel: '', reason: 'lost' }).reason, 'lost');
    assert.equal(push.decide(task({ status: 'running' }), hook()).reason, 'status');
    assert.equal(push.decide(task({ status: 'queued' }), hook()).reason, 'status');
    // 取消是用户自己按的，不推（用户已经在电脑前了）
    assert.equal(push.decide(task({ status: 'canceled' }), hook()).reason, 'status');
    // 失败要推：人不在电脑前才更需要知道
    assert.equal(push.decide(task({ status: 'failed', error: '执行器退出码 1' }), hook()).push, true);
    // Telegram 出口同样能推（不再只认群机器人）
    assert.equal(push.decide(done, { channel: 'telegram', target: '123' }).push, true);
    // 每种 skip 都能翻译成人话，界面不能用空字符串糊过去
    ['no-target', 'off', 'lost', 'status', 'already'].forEach((r) => assert.ok(push.skipText(r), '缺少说明：' + r));
  });

  check('推过一次就不再推（冷启动补消息时不重复推），失败过允许重试', () => {
    const done = task({ status: 'done', output: '做完了' });
    done.push = { at: Date.now(), ok: true, parts: 1 };
    assert.equal(push.decide(done, hook()).reason, 'already');
    done.push = { at: Date.now(), ok: false, error: '连不上群' };
    assert.equal(push.decide(done, hook()).push, true, '上次失败要允许再推一次');
  });

  /* ---------- 消息内容 ---------- */

  check('推文第一行说清「谁 / 成没成 / 哪件任务」，并带执行者与耗时', () => {
    const t = task({
      status: 'done',
      agentName: 'Codex CLI',
      ms: 47000,
      output: '写了不少东西。\n\n## 结论\n1. 纪要已整理成 3 条\n2. 产物在 files/纪要.md'
    });
    const text = push.formatTaskMessage(t, { botName: '环环' });
    const lines = text.split('\n');
    assert.equal(lines[0], '【OpenBot · 环环】派单完成：整理会议纪要');
    assert.ok(/纪要已整理成 3 条/.test(text), '结论段要带上');
    assert.ok(!/写了不少东西/.test(text), '正文过程不该整篇倒进群里');
    assert.ok(/执行者 Codex CLI · 47 秒/.test(text), '末行要有执行者与耗时：' + lines[lines.length - 1]);
  });

  check('结论太长要截断（群里一条消息，不刷屏）', () => {
    const long = '## 结论\n' + '很长的结论。'.repeat(400);
    const text = push.formatTaskMessage(task({ status: 'done', output: long }), { botName: '环环' });
    assert.ok(text.length < 700, '推文总长要压住，实际 ' + text.length);
    assert.ok(/…/.test(text), '截断要留省略号，读者能看出来被截了');
  });

  check('失败的推文带原因，不带半截正文', () => {
    const t = task({ status: 'failed', error: '执行者退出码 1，没有留下结论', output: '不该出现的半截正文' });
    const text = push.formatTaskMessage(t, { botName: '环环' });
    assert.ok(/派单失败：整理会议纪要/.test(text));
    assert.ok(/原因：执行者退出码 1/.test(text));
    assert.ok(!/不该出现的半截正文/.test(text), '失败时不该把半截输出当结论发出去');
  });

  check('缺字段时给兜底文案，不出现 undefined / null', () => {
    const t = { status: 'failed', id: 'task_x', botId: 'bot_a' };
    const text = push.formatTaskMessage(t, {});
    ['undefined', 'null', 'NaN'].forEach((bad) => assert.ok(!text.includes(bad), '推文里出现了 ' + bad + '：' + text));
    assert.ok(/常驻机器人/.test(text), '没有 bot 名时用默认称呼');
    assert.ok(/未命名任务/.test(text));
    assert.ok(/没有给出原因/.test(text));
  });

  check('结论没写「## 结论」时取最后一段，不是取第一行', () => {
    const t = task({ status: 'done', output: '第一步\n\n第二步\n\n最后一句才是结果' });
    const text = push.formatTaskMessage(t, { botName: '环环' });
    assert.ok(/最后一句才是结果/.test(text));
    assert.ok(!/第一步/.test(text));
  });

  check('产物文件名会出现在推文里（群里能知道东西落在哪）', () => {
    const t = task({ status: 'done', output: '## 结论\n做完了' });
    const text = push.formatTaskMessage(t, { botName: '环环', file: '派单-整理会议纪要.md' });
    assert.ok(/产出 派单-整理会议纪要\.md/.test(text), text);
  });

  /* ---------- 攒批：同 bot 连着跑完几件活别刷屏 ---------- */

  check('该不该现在发：队列空了就发，还在排队就攒着，攒太久先发', () => {
    const now = 1700000000000;
    assert.deepEqual(push.shouldFlush({ remaining: 0, openedAt: now }, now), { flush: true, reason: 'drained' });
    assert.deepEqual(push.shouldFlush({ remaining: 3, openedAt: now }, now + 1000), { flush: false, reason: 'holding' });
    // 执行器卡住 / 用户又派了新活：不能把结论一直压在手里
    const late = now + push.BATCH.holdMs + 1;
    assert.deepEqual(push.shouldFlush({ remaining: 3, openedAt: now }, late), { flush: true, reason: 'deadline' });
    // 边界：刚好到 holdMs 就发，不做「差一毫秒」的玄学
    assert.equal(push.shouldFlush({ remaining: 1, openedAt: now }, now + push.BATCH.holdMs).flush, true);
  });

  check('单件活不套摘要格式：与逐件推文的字面完全一致', () => {
    const t = task({ status: 'done', output: '## 结论\n三条待办已整理', ms: 3000 });
    const single = push.formatDigest([t], { botName: '环环', files: { [t.id]: '派单-整理会议纪要.md' } });
    const legacy = push.formatTaskMessage(t, { botName: '环环', file: '派单-整理会议纪要.md' });
    assert.equal(single, legacy);
  });

  check('三件活合成一条：说清几成几败、哪件、结果一句话', () => {
    const list = [
      task({ id: 'task_1', status: 'done', title: '整理纪要', output: '## 结论\n三条待办已整理', ms: 60000 }),
      task({ id: 'task_2', status: 'failed', title: '部署预发', error: '执行器退出码 1', ms: 30000 }),
      task({ id: 'task_3', status: 'done', title: '查竞品定价', output: '## 结论\n对手降价 10%', ms: 90000 })
    ];
    const text = push.formatDigest(list, { botName: '环环' });
    assert.ok(/【OpenBot · 环环】3 件派单结束：2 完成 \/ 1 失败/.test(text), text);
    assert.ok(/1\. 整理纪要 — 三条待办已整理/.test(text), text);
    assert.ok(/2\. 部署预发 — 失败：执行器退出码 1/.test(text), text);
    assert.ok(/3\. 查竞品定价 — 对手降价 10%/.test(text), text);
    assert.ok(/执行者 Codex CLI · 共 3 分钟/.test(text), text);
    assert.equal(push.summarize(list).total, 3);
    assert.equal(push.summarize(list).done, 2);
  });

  check('活太多时摘要不刷屏：只列前几件，剩下的说清还有几件', () => {
    const list = [];
    for (let i = 1; i <= 12; i += 1) {
      list.push(task({ id: 'task_' + i, status: 'done', title: '第 ' + i + ' 件', output: '## 结论\n做完了第 ' + i + ' 件' }));
    }
    const text = push.formatDigest(list, { botName: '环环' });
    assert.ok(new RegExp('12 件派单结束').test(text));
    assert.ok(text.includes('第 ' + push.BATCH.maxItems + ' 件'), '前 8 件要列出来');
    assert.ok(!text.includes('第 ' + (push.BATCH.maxItems + 1) + ' 件'), '第 9 件起不外列');
    assert.ok(/…另有 4 件，详见会话与各自产出文件/.test(text), text);
    assert.ok(text.length < 1200, '摘要在企业微信单条 2048 字节以内，实际 ' + text.length);
  });

  check('摘要里的结论压成一行：不把整篇正文倒进群里', () => {
    const long = '## 结论\n' + '很长的结论。'.repeat(300);
    const list = [
      task({ id: 'a', status: 'done', title: '长文任务', output: long }),
      task({ id: 'b', status: 'done', title: '短文任务', output: '## 结论\n好' })
    ];
    const text = push.formatDigest(list, { botName: '环环' });
    assert.ok(text.length < 700, '实际 ' + text.length);
    assert.ok(/\n2\. 短文任务/.test(text), '第二件不能被上一件的长文挤掉');
  });

  check('摘要缺字段时不出现 undefined / null', () => {
    const text = push.formatDigest([
      { status: 'failed' },
      { status: 'done' }
    ], {});
    ['undefined', 'null', 'NaN'].forEach((bad) => assert.ok(!text.includes(bad), '出现了 ' + bad + '：' + text));
    assert.ok(/未命名任务/.test(text));
    assert.ok(/没有给出原因/.test(text));
  });

  return results;
}

module.exports = { run };
