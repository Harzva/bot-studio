/**
 * 派单层测试。
 * 重点不是「能跑」，而是协议对不对：给执行者的到底是「任务 + 摘要 + 记忆」，
 * 还是把整段会话倒过去；以及队列/取消/中断恢复这些会咬人的地方。
 */
'use strict';

const assert = require('assert');

const {
  LIMITS, newTask, publicTask, composeDispatchPrompt, backgroundText, memoryText,
  pickConclusion, pruneTasks, TaskBoard
} = require('../src/tasks');

function tick(ms) {
  return new Promise((r) => setTimeout(r, ms || 0));
}

function deferred() {
  let resolve, reject;
  const p = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise: p, resolve, reject };
}

async function flushQueue() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function makeBot(extra) {
  return Object.assign({
    id: 'bot_t1',
    name: '调研员',
    persona: '你是我的调研助手，回答要短、要有出处。',
    skills: [{ name: '竞品调研', desc: '按定价/功能/渠道对比' }],
    memory: {
      profile: '用户是某景区项目的 CTO，关心获客成本。',
      journal: [{ ts: Date.now(), text: '上周定了三家竞品作为对标' }]
    },
    summary: { upTo: 40, text: '用户在筹备一个景区 AI 导览产品，正在做竞品调研。' },
    messages: [
      { role: 'user', text: '这是一段很长的历史原话，里面有很多细节，不应该整段出现在派单提示词里。'.repeat(6) },
      { role: 'bot', text: '收到，我先把竞品列出来。' }
    ],
    files: [{ id: 'f1', name: '竞品.md', content: 'A 家 199 元，B 家 299 元。' }]
  }, extra || {});
}

function makeTask(bot, extra) {
  return newTask(Object.assign({
    botId: bot.id,
    botName: bot.name,
    agentId: 'codex',
    agentName: 'Codex',
    title: '对比三家竞品定价',
    instruction: '把 A/B/C 三家的定价整理成表格，写到 price.md',
    cwd: '/tmp/work'
  }, extra || {}));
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

  /* ---------------- 提示词协议 ---------------- */

  await check('紧凑任务回复仍保留完整交付要求、指定格式与结论提取约定', async () => {
    const bot = makeBot(), task = makeTask(bot);
    task.instruction = '请详细分析，交付完整 JSON：{"rows": [1, 2], "note": "保留  双空格"}';
    const original = JSON.stringify({ bot, task });
    const prompt = composeDispatchPrompt({ bot, task });
    assert.ok(prompt.includes(require('../src/context').RESPONSE_STYLE));
    assert.ok(prompt.includes(task.instruction));
    assert.ok(prompt.includes('## 结论'));
    assert.strictEqual(JSON.stringify({ bot, task }), original);
  });

  await check('提示词：任务名与指令都在，并且明确是「单次任务」', async () => {
    const bot = makeBot();
    const p = composeDispatchPrompt({ bot, task: makeTask(bot) });
    assert.ok(p.indexOf('对比三家竞品定价') >= 0);
    assert.ok(p.indexOf('把 A/B/C 三家的定价整理成表格') >= 0);
    assert.ok(/单次任务/.test(p), '要说明这是单次任务');
    assert.ok(p.indexOf('# 任务') >= 0 && p.indexOf('# 输出要求') >= 0);
  });

  await check('提示词：不把整段历史原话倒过去（只带摘要）', async () => {
    const bot = makeBot();
    const p = composeDispatchPrompt({ bot, task: makeTask(bot) });
    assert.ok(p.indexOf('正在做竞品调研') >= 0, '摘要要在');
    assert.ok(p.indexOf('不应该整段出现在派单提示词里') < 0, '历史原话不该整段出现');
    assert.ok(p.length < 3000, '提示词不该被历史撑大：' + p.length);
  });

  await check('提示词：带人设、技能、工作目录', async () => {
    const bot = makeBot();
    const p = composeDispatchPrompt({ bot, task: makeTask(bot) });
    assert.ok(p.indexOf('调研助手') >= 0);
    assert.ok(p.indexOf('竞品调研') >= 0);
    assert.ok(p.indexOf('/tmp/work') >= 0);
  });

  await check('提示词：记忆（画像 + journal）进提示词', async () => {
    const bot = makeBot();
    const p = composeDispatchPrompt({ bot, task: makeTask(bot) });
    assert.ok(p.indexOf('景区项目的 CTO') >= 0);
    assert.ok(p.indexOf('三家竞品作为对标') >= 0);
  });

  await check('提示词：附件文件内容进提示词，超长截断', async () => {
    const bot = makeBot();
    const p = composeDispatchPrompt({
      bot,
      task: makeTask(bot),
      files: [{ name: '长文.md', content: 'x'.repeat(5000) }]
    });
    assert.ok(p.indexOf('长文.md') >= 0);
    assert.ok(p.length < 5000 + 2000, '文件要被截断：' + p.length);
  });

  await check('提示词：没有摘要时退化成「一行一条」，不是原话', async () => {
    const long = '很长的原话'.repeat(60);
    const bot = makeBot({ summary: null, messages: [{ role: 'user', text: long }] });
    const bg = backgroundText(bot);
    assert.ok(bg.length < 200, '压缩后不该很长：' + bg.length);
    assert.ok(bg.indexOf('…') >= 0, '要能看出被截断');
  });

  await check('提示词：记忆为空时不硬凑段落', async () => {
    assert.strictEqual(memoryText({ memory: { profile: '', journal: [] } }), '');
    assert.strictEqual(memoryText({}), '');
  });

  /* ---------------- 结论提取 ---------------- */

  await check('结论：优先取「## 结论」段', async () => {
    const out = '干了一堆活。\n\n## 结论\n定价已完成，见 price.md\n还有一家没查到\n\n## 备注\n别的';
    const c = pickConclusion(out, 200);
    assert.ok(c.indexOf('price.md') >= 0, c);
    assert.ok(c.indexOf('别的') < 0, '不能把下一段也吞进来：' + c);
  });

  await check('结论：没有结论段就取最后一段', async () => {
    const c = pickConclusion('第一段。\n\n最后一段才是结果。', 100);
    assert.ok(/最后一段才是结果/.test(c), c);
  });

  await check('结论：空输出返回空串（不编）', async () => {
    assert.strictEqual(pickConclusion('', 100), '');
    assert.strictEqual(pickConclusion(null, 100), '');
  });

  /* ---------------- 任务对象 ---------------- */

  await check('任务：默认排队、标题裁剪、id 唯一', async () => {
    const a = newTask({ botId: 'b1', title: '  ' });
    const b = newTask({ botId: 'b1', title: 'x' });
    assert.strictEqual(a.status, 'queued');
    assert.strictEqual(a.title, '未命名任务');
    assert.notStrictEqual(a.id, b.id);
    const long = newTask({ botId: 'b1', title: 'y'.repeat(200) });
    assert.ok(long.title.length <= 61, '标题要裁剪：' + long.title.length);
  });

  await check('任务：publicTask 不回传 prompt（里面可能有记忆）', async () => {
    const t = newTask({ botId: 'b1', title: 't', instruction: 'i' });
    t.prompt = '里面有用户记忆';
    const pub = publicTask(t);
    assert.strictEqual(pub.prompt, undefined);
    assert.ok(!JSON.stringify(pub).includes('用户记忆'));
    assert.strictEqual(pub.statusText, '排队中');
  });

  /* ---------------- 队列 ---------------- */

  await check('队列：同一个 bot 同时只跑一个', async () => {
    const started = [];
    const gates = {};
    const board = new TaskBoard({
      runner: (t) => { started.push(t.id); gates[t.id] = deferred(); return gates[t.id].promise; }
    });
    const a = newTask({ botId: 'b1', title: 'A' });
    const b = newTask({ botId: 'b1', title: 'B', createdAt: a.createdAt + 1 });
    board.enqueue(a);
    board.enqueue(b);
    await tick(10);
    assert.deepStrictEqual(started, [a.id], '只该先跑 A：' + JSON.stringify(started));
    assert.strictEqual(board.get(b.id).status, 'queued');
    gates[a.id].resolve({ text: 'done A' });
    await tick(10);
    assert.deepStrictEqual(started, [a.id, b.id], 'A 完了才轮到 B');
    gates[b.id].resolve({ text: 'done B' });
    await tick(10);
  });

  await check('队列：不同 bot 可以并行（上限 2）', async () => {
    const started = [];
    const board = new TaskBoard({
      runner: (t) => { started.push(t.botId); return new Promise(() => {}); }
    });
    board.enqueue(newTask({ botId: 'b1', title: 'A' }));
    board.enqueue(newTask({ botId: 'b2', title: 'B' }));
    board.enqueue(newTask({ botId: 'b3', title: 'C' }));
    await tick(10);
    assert.deepStrictEqual(started.sort(), ['b1', 'b2']);
    assert.strictEqual(board.active().length, 3, '三个都还没结束');
    assert.strictEqual(board.list('b3')[0].status, 'queued');
  });

  await check('队列：先派先跑（FIFO）', async () => {
    const order = [];
    const board = new TaskBoard({
      runner: (t) => { order.push(t.title); return Promise.resolve({ text: 'ok' }); }
    });
    board.enqueue(newTask({ botId: 'b1', title: 'first', createdAt: 1 }));
    board.enqueue(newTask({ botId: 'b1', title: 'second', createdAt: 2 }));
    await tick(20);
    assert.deepStrictEqual(order, ['first', 'second']);
  });

  await check('退出：close 幂等中止存活执行者，后续任务不启动且拒绝新派单', async () => {
    const gate = deferred();
    const started = [];
    let signal;
    let aborts = 0;
    const board = new TaskBoard({
      limits: { parallel: 1 },
      runner: (task, ctx) => {
        started.push(task.id);
        signal = ctx.signal;
        signal.addEventListener('abort', () => { aborts++; });
        return gate.promise;
      }
    });
    const first = newTask({ botId: 'b1', title: '正在执行', createdAt: 1 });
    const queued = newTask({ botId: 'b2', title: '等候执行', createdAt: 2 });
    board.enqueue(first);
    board.enqueue(queued);
    await flushQueue();
    board.close();
    board.close();
    assert.strictEqual(board.closed, true);
    assert.strictEqual(signal.aborted, true);
    assert.strictEqual(aborts, 1);
    assert.strictEqual(board.get(first.id).status, 'running', 'close 不伪造任务终态');
    assert.throws(() => board.enqueue(newTask({ botId: 'b3', title: '退出后的派单' })), { code: 'APP_SHUTTING_DOWN' });
    assert.strictEqual(board.tasks.length, 2, '被拒派单不进入持久队列');
    gate.resolve({ text: '已执行完的真实结果' });
    await flushQueue();
    board.pump();
    assert.deepStrictEqual(started, [first.id]);
    assert.strictEqual(board.get(queued.id).status, 'queued');
    assert.strictEqual(board.get(first.id).status, 'interrupted');
    assert.strictEqual(board.live.size, 0);

    const restored = new TaskBoard();
    restored.load(board.tasks);
    assert.strictEqual(restored.get(queued.id).status, 'interrupted');
    assert.strictEqual(restored.get(first.id).status, 'interrupted');
  });

  await check('退出：入队后立即 close 不会在微任务中启动新执行者', async () => {
    let runs = 0;
    const board = new TaskBoard({ runner: async () => { runs++; return { text: '不应执行' }; } });
    const task = newTask({ botId: 'b1', title: '尚未调用执行器' });
    board.enqueue(task);
    board.close();
    await flushQueue();
    assert.strictEqual(runs, 0);
    assert.strictEqual(board.live.size, 0);
    assert.strictEqual(board.get(task.id).status, 'running', '留存未完成状态供重启恢复');
    const restored = new TaskBoard();
    restored.load(board.tasks);
    assert.strictEqual(restored.get(task.id).status, 'interrupted');
  });

  for (const outcome of ['reject', 'resolve']) {
    await check('退出：中止后的' + (outcome === 'reject' ? '拒绝' : '迟到结果') + '持久标为 interrupted，重启不重放', async () => {
      const gate = deferred();
      const events = [];
      let saved, signal;
      const board = new TaskBoard({
        persist: (tasks) => { saved = JSON.parse(JSON.stringify(tasks)); },
        notify: (task, extra) => events.push({ task, final: !!(extra && extra.final) }),
        runner: (task, ctx) => { signal = ctx.signal; return gate.promise; }
      });
      const task = newTask({ botId: 'b1', title: '退出中的任务' });
      board.enqueue(task);
      await flushQueue();
      board.close();
      assert.strictEqual(signal.aborted, true);
      if (outcome === 'reject') gate.reject(new Error('已停止'));
      else gate.resolve({ text: '退出后迟到的执行输出' });
      await flushQueue();

      assert.strictEqual(task.status, 'interrupted');
      assert.strictEqual(task.output, '');
      assert.strictEqual(task.chars, 0);
      assert.match(task.error, /应用退出.*已中断.*已经发生的操作仍需核查/);
      assert.strictEqual(board.live.size, 0);
      assert.strictEqual(saved[0].status, 'interrupted');
      const final = events.filter(event => event.final);
      assert.strictEqual(final.length, 1);
      assert.strictEqual(final[0].task.status, 'interrupted');
      let replayed = 0;
      const cold = new TaskBoard({ runner: () => { replayed++; return { text: '不应执行' }; } });
      cold.load(saved);
      cold.pump();
      await flushQueue();
      assert.strictEqual(cold.get(task.id).status, 'interrupted');
      assert.strictEqual(replayed, 0);
    });
  }

  /* ---------------- 结果与失败 ---------------- */

  await check('结果：完成后状态 done，正文入库、时长有值', async () => {
    const board = new TaskBoard({ runner: () => Promise.resolve({ text: '产出：price.md' }) });
    const t = newTask({ botId: 'b1', title: 'A' });
    board.enqueue(t);
    await tick(20);
    const got = board.get(t.id);
    assert.strictEqual(got.status, 'done');
    assert.ok(got.output.indexOf('price.md') >= 0);
    assert.ok(got.endedAt >= got.startedAt);
    assert.ok(got.chars > 0);
  });

  await check('结果：执行者报错 → failed，错误原文保留', async () => {
    const board = new TaskBoard({ runner: () => Promise.reject(new Error('codex 退出（code 1）')) });
    const t = newTask({ botId: 'b1', title: 'A' });
    board.enqueue(t);
    await tick(20);
    const got = board.get(t.id);
    assert.strictEqual(got.status, 'failed');
    assert.ok(/code 1/.test(got.error), got.error);
  });

  await check('结果：空输出算失败，不假装完成', async () => {
    const board = new TaskBoard({ runner: () => Promise.resolve({ text: '   ' }) });
    const t = newTask({ botId: 'b1', title: 'A' });
    board.enqueue(t);
    await tick(20);
    assert.strictEqual(board.get(t.id).status, 'failed');
    assert.ok(/没有返回/.test(board.get(t.id).error));
  });

  await check('取消：跑着的任务变 canceled，不会被迟到的失败覆盖', async () => {
    let abortSignal = null;
    const gate = deferred();
    const board = new TaskBoard({
      runner: (t, ctx) => { abortSignal = ctx.signal; return gate.promise; }
    });
    const t = newTask({ botId: 'b1', title: 'A' });
    board.enqueue(t);
    await tick(10);
    board.cancel(t.id);
    assert.strictEqual(board.get(t.id).status, 'canceled');
    assert.ok(abortSignal && abortSignal.aborted, '要真的把中止信号传下去');
    gate.reject(new Error('被杀了'));
    await tick(10);
    assert.strictEqual(board.get(t.id).status, 'canceled', '取消不是失败');
  });

  await check('取消：排队中的任务不会被执行', async () => {
    const started = [];
    const board = new TaskBoard({
      runner: (t) => { started.push(t.title); return new Promise(() => {}); }
    });
    const a = newTask({ botId: 'b1', title: 'A' });
    const b = newTask({ botId: 'b1', title: 'B', createdAt: a.createdAt + 1 });
    board.enqueue(a);
    board.enqueue(b);
    await tick(10);
    board.cancel(b.id);
    assert.strictEqual(board.get(b.id).status, 'canceled');
    assert.deepStrictEqual(started, ['A']);
  });

  await check('取消：已经结束的任务给出明确拒绝', async () => {
    const board = new TaskBoard({ runner: () => Promise.resolve({ text: 'ok' }) });
    const t = newTask({ botId: 'b1', title: 'A' });
    board.enqueue(t);
    await tick(20);
    const r = board.cancel(t.id);
    assert.strictEqual(r.ok, false);
    assert.ok(/已经结束/.test(r.message));
  });

  await check('取消：裁剪历史时保留尚未退出的执行者，退出后释放唯一槽位', async () => {
    const started = [];
    const gates = new Map();
    const board = new TaskBoard({
      limits: { parallel: 1, keepPerBot: 2 },
      runner: (task) => {
        started.push(task.id);
        const gate = deferred();
        gates.set(task.id, gate);
        return gate.promise;
      }
    });
    const first = newTask({ botId: 'b1', title: '仍在退出', createdAt: 1 });
    board.enqueue(first);
    await flushQueue();
    board.cancel(first.id);
    for (let i = 0; i < 4; i++) {
      const canceled = newTask({ botId: 'b1', title: '取消排队', createdAt: i + 2 });
      board.enqueue(canceled);
      board.cancel(canceled.id);
    }
    const next = newTask({ botId: 'b1', title: '等候接班', createdAt: 10 });
    board.enqueue(next);
    await flushQueue();
    assert.strictEqual(board.get(first.id), first, '尚未退出的 canceled 任务不能被历史裁剪删除');
    assert.notStrictEqual(first.resultPending, true, '执行者占用不能冒充结果待保存');
    assert.strictEqual(board.list('b1').length, 4, '只保留两条历史、一个尚未退出的执行者和一个排队任务');
    assert.deepStrictEqual(started, [first.id]);

    gates.get(first.id).resolve({ text: '迟到结果' });
    await flushQueue();
    assert.deepStrictEqual(started, [first.id, next.id], '执行者退出后必须继续消费队列');
    assert.strictEqual(board.live.has(first.id), false);
    assert.strictEqual(board.get(first.id).status, 'canceled');

    const later = newTask({ botId: 'b1', title: '继续排队', createdAt: 11 });
    board.enqueue(later);
    assert.strictEqual(board.get(first.id), null, '执行者退出后可以按正常历史上限清理');
    assert.strictEqual(board.list('b1').length, 4, '清理后仍只保留两条历史和两个未完成任务');
    board.cancel(later.id);
    gates.get(next.id).resolve({ text: '完成' });
    await flushQueue();
    assert.strictEqual(board.live.size, 0);
  });

  await check('取消：双槽位下同一 bot 等待旧执行者退出，其他 bot 仍可并行', async () => {
    const started = [];
    const gates = new Map();
    const board = new TaskBoard({
      limits: { parallel: 2, keepPerBot: 2 },
      runner: (task) => {
        started.push(task.id);
        const gate = deferred();
        gates.set(task.id, gate);
        return gate.promise;
      }
    });
    const first = newTask({ botId: 'b1', title: '仍在退出', createdAt: 1 });
    board.enqueue(first);
    await flushQueue();
    board.cancel(first.id);
    for (let i = 0; i < 4; i++) {
      const task = newTask({ botId: 'b1', title: '取消排队', createdAt: i + 2 });
      board.enqueue(task);
      board.cancel(task.id);
    }
    const sameBot = newTask({ botId: 'b1', title: '同 bot 后续', createdAt: 10 });
    const otherBot = newTask({ botId: 'b2', title: '其他 bot', createdAt: 11 });
    board.enqueue(sameBot);
    board.enqueue(otherBot);
    await flushQueue();
    assert.deepStrictEqual(started, [first.id, otherBot.id]);
    assert.strictEqual(board.get(sameBot.id).status, 'queued');
    gates.get(otherBot.id).resolve({ text: '其他 bot 完成' });
    await flushQueue();
    assert.strictEqual(board.get(sameBot.id).status, 'queued', '空余槽位不能绕过同 bot 占用');
    gates.get(first.id).resolve({ text: '旧执行者退出' });
    await flushQueue();
    assert.deepStrictEqual(started, [first.id, otherBot.id, sameBot.id]);
    gates.get(sameBot.id).resolve({ text: '同 bot 完成' });
    await flushQueue();
    assert.strictEqual(board.live.size, 0);
  });

  await check('队列：记录意外丢失时完成回调仍释放槽位并唤醒排队任务', async () => {
    const firstGate = deferred();
    const nextGate = deferred();
    const started = [];
    const board = new TaskBoard({
      limits: { parallel: 1 },
      runner: (task) => {
        started.push(task.id);
        return task.id === 'missing' ? firstGate.promise : nextGate.promise;
      }
    });
    board.enqueue(newTask({ id: 'missing', botId: 'b1', title: '将丢失的记录', createdAt: 1 }));
    board.enqueue(newTask({ id: 'next', botId: 'b2', title: '下一个任务', createdAt: 2 }));
    await flushQueue();
    board.tasks = board.tasks.filter(task => task.id !== 'missing');
    firstGate.resolve({ text: '已退出' });
    await flushQueue();
    assert.strictEqual(board.live.has('missing'), false);
    assert.deepStrictEqual(started, ['missing', 'next']);
    nextGate.resolve({ text: '完成' });
    await flushQueue();
    assert.strictEqual(board.live.size, 0);
  });

  /* ---------------- 持久化 / 恢复 ---------------- */

  await check('入队：裁剪后的保存失败回滚任务列表，保留原历史与执行者占用', async () => {
    const gate = deferred();
    let failSave = false;
    const board = new TaskBoard({
      limits: { parallel: 1, keepPerBot: 1 },
      runner: () => gate.promise,
      persist: () => { if (failSave) throw new Error('owned enqueue failure'); }
    });
    const live = newTask({ botId: 'b1', title: '仍在退出', createdAt: 1 });
    board.enqueue(live);
    await flushQueue();
    board.cancel(live.id);
    for (let i = 0; i < 2; i++) {
      const task = newTask({ botId: 'b1', title: '取消排队', createdAt: i + 2 });
      board.enqueue(task);
      board.cancel(task.id);
    }
    const before = board.tasks;
    const ids = before.map(task => task.id);
    failSave = true;
    const rejected = newTask({ botId: 'b1', title: '保存失败', createdAt: 10 });
    assert.throws(() => board.enqueue(rejected), /owned enqueue failure/);
    assert.strictEqual(board.tasks, before, '恢复裁剪前的同一个列表');
    assert.deepStrictEqual(board.tasks.map(task => task.id), ids);
    assert.strictEqual(board.get(rejected.id), null);
    assert.strictEqual(board.get(live.id), live);
    assert.strictEqual(board.live.has(live.id), true);
    failSave = false;
    gate.resolve({ text: '退出' });
    await flushQueue();
    assert.strictEqual(board.live.size, 0);
  });

  await check('终结态保存失败保留真实执行结论，不把成功变成执行失败或重跑', async () => {
    const events = [];
    let runs = 0;
    const board = new TaskBoard({
      runner: async () => { runs++; return { text: '已经产出的结论' }; },
      persist: list => {
        if (list.some(t => t.status === 'done')) throw new Error('owned disk failure');
      },
      notify: (task, extra) => events.push({ task, final: !!(extra && extra.final) })
    });
    const task = newTask({ botId: 'b1', title: '落盘故障' });
    board.enqueue(task);
    await tick(20);
    assert.strictEqual(runs, 1);
    assert.strictEqual(board.get(task.id).status, 'done');
    assert.strictEqual(board.get(task.id).output, '已经产出的结论');
    const final = events.find(e => e.final).task;
    assert.strictEqual(final.resultPending, true);
    assert.match(final.resultError, /owned disk failure/);
    assert.strictEqual(final.error, '');
  });

  await check('恢复：上次没跑完的标成 interrupted，不静默重跑', async () => {
    const saved = [];
    const board = new TaskBoard({ runner: () => Promise.resolve({ text: 'ok' }), persist: (l) => saved.push(l) });
    board.load([
      { id: 't1', botId: 'b1', title: '跑着的', status: 'running', createdAt: 1 },
      { id: 't2', botId: 'b1', title: '排队的', status: 'queued', createdAt: 2 },
      { id: 't3', botId: 'b1', title: '完成的', status: 'done', output: 'x', createdAt: 3 }
    ]);
    assert.strictEqual(board.get('t1').status, 'interrupted');
    assert.strictEqual(board.get('t2').status, 'interrupted');
    assert.strictEqual(board.get('t3').status, 'done');
    assert.ok(/没跑完/.test(board.get('t1').error));
    assert.ok(saved.length >= 1, '恢复后要落盘');
  });

  await check('落盘：每次状态变化都会 persist', async () => {
    let writes = 0;
    const board = new TaskBoard({
      runner: () => Promise.resolve({ text: 'ok' }),
      persist: () => { writes++; }
    });
    const t = newTask({ botId: 'b1', title: 'A' });
    board.enqueue(t);        // 入队 1 次
    await tick(20);          // 开始 + 结束各 1 次
    assert.ok(writes >= 2, '至少要写几次：' + writes);
  });

  await check('清理：每个 bot 只留最近 N 条终结态，进行中的不动', async () => {
    const list = [];
    for (let i = 0; i < 8; i++) {
      list.push({ id: 'old' + i, botId: 'b1', status: 'done', createdAt: i });
    }
    list.push({ id: 'run1', botId: 'b1', status: 'running', createdAt: 100 });
    const kept = pruneTasks(list, 3);
    const ids = kept.map((t) => t.id);
    assert.ok(ids.includes('run1'), '进行中的不能被清掉');
    assert.deepStrictEqual(ids.filter((x) => x.indexOf('old') === 0).sort(), ['old5', 'old6', 'old7']);
  });

  await check('清理：终态结果待保存时不裁剪，保留冷启动补偿所需输出', async () => {
    const pending = { id: 'pending', botId: 'b1', status: 'done', resultPending: true, output: '可恢复的产物', createdAt: 1 };
    const done = Array.from({ length: 40 }, (_, i) => ({ id: 'done_' + i, botId: 'b1', status: 'done', createdAt: i + 2 }));
    const kept = pruneTasks([pending, ...done], 30);
    assert.strictEqual(kept.length, 31);
    assert.strictEqual(kept.find(t => t.id === 'pending'), pending);
    assert.strictEqual(kept.find(t => t.id === 'pending').output, '可恢复的产物');
    assert.strictEqual(pruneTasks([{ ...pending, resultPending: false }, ...done], 30).some(t => t.id === 'pending'), false);
  });

  await check('事件：终结时 notify 带 final 标记', async () => {
    const events = [];
    const board = new TaskBoard({
      runner: () => Promise.resolve({ text: 'ok' }),
      notify: (t, extra) => events.push({ status: t.status, final: !!(extra && extra.final) })
    });
    board.enqueue(newTask({ botId: 'b1', title: 'A' }));
    await tick(20);
    assert.ok(events.some((e) => e.status === 'queued' && !e.final));
    assert.ok(events.some((e) => e.status === 'running' && !e.final));
    assert.ok(events.some((e) => e.status === 'done' && e.final));
  });

  await check('上限：指令超长会被裁掉（避免把整篇文档塞进 argv）', async () => {
    const t = newTask({ botId: 'b1', title: 'A', instruction: 'x'.repeat(LIMITS.maxInstruction + 500) });
    assert.ok(t.instruction.length <= LIMITS.maxInstruction + 1);
  });

  return results;
}

module.exports = { run };
