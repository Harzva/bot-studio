/**
 * 长期计划台账（scripts/plan.js）。
 *
 * 盯的是「自动推进会不会走偏」：
 *   1. 真的计划文件必须自检通过，且下一条是 P0；
 *   2. 坏计划要被拦住 —— 重复 id、依赖不存在、成环、done 没证据、blocked 没原因；
 *   3. 同一时间只能有一条 doing（两头各改一半是最难查的状态）；
 *   4. 依赖没做完的条目不能被 claim，报错要说是谁在等。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const plan = require('../scripts/plan');

const item = (id, extra) => Object.assign({
  id,
  title: id,
  priority: 'P0',
  status: 'todo',
  acceptance: '有断言',
  dependsOn: []
}, extra || {});

const make = (items) => ({ version: 1, items });

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  /* ---------- 一、真的计划 ---------- */

  await check('真实计划文件自检通过', () => {
    const errors = plan.validate(plan.load());
    assert.deepStrictEqual(errors, []);
  });

  await check('真实计划的下一条就是排序后的第一条，且候选不越过它', () => {
    const real = plan.load();
    const pick = plan.next(real, 3);
    assert.ok(pick.top, '没有可开工的条目');
    // 原来这里写成「每个候选都是 P0」，那断言的是「台账里恰好还剩 3 条以上 P0」这个巧合，
    // 而不是排序规则：doing 占掉一条 P0 之后候选窗口自然落到 P1，测试就红了（第 31 轮撞上）。
    // 后来改成「一旦 P1 出现，后面不许再冒 P0」——那也错了：排序是**阶段优先于优先级**，
    // S1 的 P2 本来就该排在 S2 的 P0 前面（第 35 轮，doing 占掉 S1 最后一条 P0 时撞上）。
    // 真正无条件的性质只有一条：**同一阶段内**不许出现优先级倒挂。
    const prio = { P0: 0, P1: 1, P2: 2 };
    const floorByStage = new Map();
    pick.candidates.forEach((c) => {
      const rank = prio[c.priority] ?? 9;
      const floor = floorByStage.has(c.stage) ? floorByStage.get(c.stage) : -1;
      assert.ok(rank >= floor, '同阶段里优先级倒挂：' + c.id + '（' + c.stage + ' ' + c.priority + '）');
      floorByStage.set(c.stage, rank);
    });
    // 同样别再断言「同一阶段至少还剩一条 P0」——那要求台账里恰好有两条以上 P0 可开工，
    // 唯一的一条被 claim 成 doing 就红。排序规则本身可以无条件验：没有任何可开工条目
    // 排在 top 前面（阶段更早，或同阶段优先级更高）。
    const stageRank = { S1: 1, S2: 2, S3: 3, S4: 4, S5: 5, S6: 6 };
    const prioRank = { P0: 0, P1: 1, P2: 2 };
    const all = plan.next(real, 9999);
    const ahead = [pick.top].concat(all.candidates).find((c) => {
      if (c.id === pick.top.id) return false;
      const s = (stageRank[c.stage] || 9) - (stageRank[pick.top.stage] || 9);
      if (s !== 0) return s < 0;
      return (prioRank[c.priority] ?? 9) < (prioRank[pick.top.priority] ?? 9);
    });
    assert.ok(!ahead, '有更该先做的条目排在后面：' + (ahead && ahead.id));
  });

  await check('真实计划里 blocked 都写了原因', () => {
    const real = plan.load();
    real.items.filter((i) => i.status === 'blocked').forEach((i) => {
      assert.ok(i.blockedReason && i.blockedReason.length, i.id + ' 没写原因');
    });
  });

  await check('真实计划的 id 全部唯一', () => {
    const real = plan.load();
    const ids = real.items.map((i) => i.id);
    assert.strictEqual(new Set(ids).size, ids.length);
  });

  /* ---------- 二、坏计划要被拦住 ---------- */

  await check('重复 id 被拦住', () => {
    const errors = plan.validate(make([item('a'), item('a')]));
    assert.ok(errors.some((e) => e.includes('id 重复')), errors.join(' / '));
  });

  await check('依赖不存在的条目被拦住', () => {
    const errors = plan.validate(make([item('a', { dependsOn: ['ghost'] })]));
    assert.ok(errors.some((e) => e.includes('不存在的条目')), errors.join(' / '));
  });

  await check('依赖成环被拦住', () => {
    const errors = plan.validate(make([
      item('a', { dependsOn: ['b'] }),
      item('b', { dependsOn: ['a'] })
    ]));
    assert.ok(errors.some((e) => e.includes('成环')), errors.join(' / '));
  });

  await check('依赖自己被拦住', () => {
    const errors = plan.validate(make([item('a', { dependsOn: ['a'] })]));
    assert.ok(errors.some((e) => e.includes('不能依赖自己')), errors.join(' / '));
  });

  await check('done 没有证据被拦住', () => {
    const errors = plan.validate(make([item('a', { status: 'done' })]));
    assert.ok(errors.some((e) => e.includes('没有 evidence')), errors.join(' / '));
  });

  await check('done 的证据指向不存在的文件被拦住', () => {
    const errors = plan.validate(make([
      item('a', { status: 'done', evidence: ['docs/definitely-not-here.md'] })
    ]));
    assert.ok(errors.some((e) => e.includes('证据路径不存在')), errors.join(' / '));
  });

  await check('done 的证据是数字/文字时不要求是路径', () => {
    const errors = plan.validate(make([
      item('a', { status: 'done', evidence: ['单元 800/800', '真 Electron 15/15'] })
    ]));
    assert.deepStrictEqual(errors, []);
  });

  await check('blocked 没写原因被拦住', () => {
    const errors = plan.validate(make([item('a', { status: 'blocked' })]));
    assert.ok(errors.some((e) => e.includes('blockedReason')), errors.join(' / '));
  });

  await check('doing 没有 claimedAt 被拦住', () => {
    const errors = plan.validate(make([item('a', { status: 'doing' })]));
    assert.ok(errors.some((e) => e.includes('claimedAt')), errors.join(' / '));
  });

  await check('同时两条 doing 被拦住', () => {
    const errors = plan.validate(make([
      item('a', { status: 'doing', claimedAt: '2026-10-19T00:00:00Z' }),
      item('b', { status: 'doing', claimedAt: '2026-10-19T00:00:00Z' })
    ]));
    assert.ok(errors.some((e) => e.includes('同时有 2 条 doing')), errors.join(' / '));
  });

  await check('未知状态 / 优先级被拦住', () => {
    const errors = plan.validate(make([item('a', { status: 'wip', priority: 'P9' })]));
    assert.ok(errors.some((e) => e.includes('status')), errors.join(' / '));
    assert.ok(errors.some((e) => e.includes('priority')), errors.join(' / '));
  });

  /* ---------- 三、选条：优先级 + 依赖 ---------- */

  await check('P0 排在 P1 前面，同优先级按文件顺序', () => {
    const p = make([
      item('low', { priority: 'P1' }),
      item('first', { priority: 'P0' }),
      item('second', { priority: 'P0' })
    ]);
    assert.deepStrictEqual(plan.ready(p).map((i) => i.id), ['first', 'second', 'low']);
  });

  await check('依赖没 done 的条目不进入可开工队列', () => {
    const p = make([
      item('base'),
      item('child', { dependsOn: ['base'] })
    ]);
    assert.deepStrictEqual(plan.ready(p).map((i) => i.id), ['base']);
    p.items[0].status = 'done';
    p.items[0].evidence = ['单元 1/1'];
    assert.deepStrictEqual(plan.ready(p).map((i) => i.id), ['child']);
  });

  await check('blocked 与 done 都不进可开工队列', () => {
    const p = make([
      item('a', { status: 'blocked', blockedReason: '等凭证' }),
      item('b', { status: 'done', evidence: ['单元 1/1'] }),
      item('c')
    ]);
    assert.deepStrictEqual(plan.ready(p).map((i) => i.id), ['c']);
  });

  await check('全被卡住时 next 返回 null 而不是乱给一条', () => {
    const p = make([item('a', { status: 'blocked', blockedReason: '等凭证' })]);
    assert.strictEqual(plan.next(p).top, null);
  });

  /* ---------- 四、推进：claim / done / block ---------- */

  await check('claim 写入 doing 与时间', () => {
    const p = make([item('a')]);
    const got = plan.claim(p, 'a', '2026-10-19T06:00:00Z');
    assert.strictEqual(got.status, 'doing');
    assert.strictEqual(got.claimedAt, '2026-10-19T06:00:00Z');
  });

  await check('同一时间只允许一条 doing', () => {
    const p = make([item('a'), item('b')]);
    plan.claim(p, 'a');
    assert.throws(() => plan.claim(p, 'b'), /已经有一条在做/);
  });

  await check('重复 claim 同一条不算错（恢复现场用）', () => {
    const p = make([item('a')]);
    plan.claim(p, 'a', '2026-10-19T06:00:00Z');
    assert.strictEqual(plan.claim(p, 'a').status, 'doing');
  });

  await check('依赖没完成时 claim 报错并说在等谁', () => {
    const p = make([item('base'), item('child', { dependsOn: ['base'] })]);
    assert.throws(() => plan.claim(p, 'child'), /还没解锁，等：base/);
  });

  await check('done 必须带证据', () => {
    const p = make([item('a')]);
    assert.throws(() => plan.done(p, 'a', ''), /必须带证据/);
    assert.throws(() => plan.done(p, 'a', ' ; '), /必须带证据/);
  });

  await check('done 拆开多条证据并清掉 claimedAt 之外的状态', () => {
    const p = make([item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' })]);
    const got = plan.done(p, 'a', '单元 800/800; 真 Electron 15/15', '2026-10-19T07:00:00Z');
    assert.strictEqual(got.status, 'done');
    assert.deepStrictEqual(got.evidence, ['单元 800/800', '真 Electron 15/15']);
    assert.strictEqual(got.completedAt, '2026-10-19T07:00:00Z');
  });

  await check('block 必须写原因，写完后不能再 claim', () => {
    const p = make([item('a')]);
    assert.throws(() => plan.block(p, 'a', '  '), /必须写原因/);
    const got = plan.block(p, 'a', '需要企业应用凭证');
    assert.strictEqual(got.status, 'blocked');
    assert.strictEqual(got.blockedReason, '需要企业应用凭证');
    assert.throws(() => plan.claim(p, 'a'), /blocked/);
  });

  await check('已完成的不允许改成 blocked', () => {
    const p = make([item('a', { status: 'done', evidence: ['单元 1/1'] })]);
    assert.throws(() => plan.block(p, 'a', '反悔'), /已经做完/);
  });

  await check('save/load 往返保持条目', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-plan-'));
    const file = path.join(dir, 'plan.json');
    const p = make([item('a')]);
    plan.claim(p, 'a', '2026-10-19T06:00:00Z');
    plan.save(p, file);
    const back = plan.load(file);
    assert.strictEqual(back.items[0].status, 'doing');
    assert.strictEqual(back.items[0].claimedAt, '2026-10-19T06:00:00Z');
    assert.ok(back.updatedAt);
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  });

  await check('读不到文件时报错清楚，不是崩栈', () => {
    assert.throws(() => plan.load('/tmp/definitely-no-such-plan.json'), /读不到计划文件/);
  });

  /* ---------- 五、阶段与 15 分钟切片 ---------- */

  await check('真实计划覆盖 S1–S6，没有空段', () => {
    const rows = plan.stageSummary(plan.load());
    assert.deepStrictEqual(rows.map((r) => r.stage), plan.STAGES);
    rows.forEach((r) => assert.ok(r.total > 0, r.stage + ' 没有条目'));
  });

  await check('阶段优先于优先级：S1 的 P1 排在 S2 的 P0 前面', () => {
    const p = make([
      item('later-p0', { stage: 'S2', priority: 'P0' }),
      item('early-p1', { stage: 'S1', priority: 'P1' })
    ]);
    assert.deepStrictEqual(plan.ready(p).map((i) => i.id), ['early-p1', 'later-p0']);
  });

  await check('同一阶段里 P0 仍排在 P1 前面', () => {
    const p = make([
      item('s1-p1', { stage: 'S1', priority: 'P1' }),
      item('s1-p0', { stage: 'S1', priority: 'P0' })
    ]);
    assert.deepStrictEqual(plan.ready(p).map((i) => i.id), ['s1-p0', 's1-p1']);
  });

  await check('可只看某一段的候选', () => {
    const p = make([
      item('a', { stage: 'S1' }),
      item('b', { stage: 'S2' })
    ]);
    assert.deepStrictEqual(plan.ready(p, { stage: 'S2' }).map((i) => i.id), ['b']);
  });

  await check('未知 stage 被拦住', () => {
    const errors = plan.validate(make([item('a', { stage: 'S9' })]));
    assert.ok(errors.some((e) => e.includes('stage')), errors.join(' / '));
  });

  await check('stageSummary 数得对，并把空段留成 total 0', () => {
    const p = make([
      item('a', { stage: 'S1' }),
      item('b', { stage: 'S1', status: 'done', evidence: ['单元 1/1'] }),
      item('c', { stage: 'S2', status: 'blocked', blockedReason: '等凭证' })
    ]);
    const rows = plan.stageSummary(p);
    const s1 = rows.find((r) => r.stage === 'S1');
    const s3 = rows.find((r) => r.stage === 'S3');
    assert.deepStrictEqual({ total: s1.total, todo: s1.todo, done: s1.done, ready: s1.ready },
      { total: 2, todo: 1, done: 1, ready: 1 });
    assert.strictEqual(s3.total, 0);
  });

  await check('note 记下进度但不结项，也不改 doing', () => {
    const p = make([item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' })]);
    const got = plan.note(p, 'a', '接线完成，缺断言', '2026-10-19T06:10:00Z');
    assert.strictEqual(got.status, 'doing');
    assert.deepStrictEqual(got.progress, [{ at: '2026-10-19T06:10:00Z', text: '接线完成，缺断言' }]);
    assert.strictEqual(got.updatedAt, '2026-10-19T06:10:00Z');
  });

  await check('note 只留最近 12 条，空内容被拒', () => {
    const p = make([item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' })]);
    for (let i = 0; i < 14; i++) plan.note(p, 'a', 'step ' + i);
    assert.strictEqual(p.items[0].progress.length, 12);
    assert.strictEqual(p.items[0].progress[11].text, 'step 13');
    assert.throws(() => plan.note(p, 'a', '   '), /必须写内容/);
  });

  await check('doing 未超时不让人接手', () => {
    const p = make([item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' })]);
    p.staleMinutes = 20;
    assert.throws(() => plan.takeover(p, 'a', '2026-10-19T06:05:00Z'), /才过了 5 分钟/);
  });

  await check('doing 超时可以接手，并留下接手记录', () => {
    const p = make([item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' })]);
    p.staleMinutes = 20;
    const got = plan.takeover(p, 'a', '2026-10-19T06:35:00Z');
    assert.strictEqual(got.claimedAt, '2026-10-19T06:35:00Z');
    assert.ok(got.progress[0].text.includes('本轮接手'), got.progress[0].text);
    assert.strictEqual(plan.stale(p, '2026-10-19T06:36:00Z'), null);
  });

  await check('上一条 stale 时，claim 另一条会提示先接手而不是硬开工', () => {
    const p = make([
      item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' }),
      item('b')
    ]);
    p.staleMinutes = 20;
    assert.throws(() => plan.claim(p, 'b', '2026-10-19T06:40:00Z'), /takeover a/);
  });

  await check('takeover 不接受非 doing 的条目', () => {
    const p = make([item('a')]);
    assert.throws(() => plan.takeover(p, 'a'), /不是 doing/);
  });

  await check('有未超时的 doing 时，这一轮是接着它，而不是另给一条', () => {
    const p = make([
      item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' }),
      item('b')
    ]);
    p.staleMinutes = 20;
    const act = plan.nextAction(p, '2026-10-19T06:05:00Z');
    assert.strictEqual(act.resume, true);
    assert.strictEqual(act.top.id, 'a');
    assert.deepStrictEqual(act.candidates, []);
    assert.strictEqual(act.minutes, 5);
  });

  await check('doing 超时后转为正常取条（并提示接手）', () => {
    const p = make([
      item('a', { status: 'doing', claimedAt: '2026-10-19T06:00:00Z' }),
      item('b')
    ]);
    p.staleMinutes = 20;
    const act = plan.nextAction(p, '2026-10-19T06:40:00Z');
    assert.strictEqual(act.resume, false);
    assert.strictEqual(act.top.id, 'b');
  });

  await check('没有 doing 时按阶段取第一条', () => {
    const p = make([
      item('later', { stage: 'S2', priority: 'P0' }),
      item('early', { stage: 'S1', priority: 'P1' })
    ]);
    assert.strictEqual(plan.nextAction(p).top.id, 'early');
  });

  /* ---------- 六、10 分钟一档的运行锁 ---------- */

  await check('上一轮还在跑时，本轮取锁失败且不写文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-lock-'));
    const lock = path.join(dir, 'loop.lock');
    const first = plan.beginLock(lock, '2026-10-19T07:00:00Z', 12);
    assert.strictEqual(first.ok, true);
    const second = plan.beginLock(lock, '2026-10-19T07:06:00Z', 12);
    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.holder.minutes, 6);
    fs.unlinkSync(lock);
    fs.rmdirSync(dir);
  });

  await check('上一轮超过预算视为已死，可以覆盖锁', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-lock-'));
    const lock = path.join(dir, 'loop.lock');
    plan.beginLock(lock, '2026-10-19T07:00:00Z', 12);
    const again = plan.beginLock(lock, '2026-10-19T07:30:00Z', 12);
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.tookOver, true);
    fs.unlinkSync(lock);
    fs.rmdirSync(dir);
  });

  await check('end 放锁后可以立刻再取', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-lock-'));
    const lock = path.join(dir, 'loop.lock');
    plan.beginLock(lock, '2026-10-19T07:00:00Z', 12);
    assert.strictEqual(plan.endLock(lock), true);
    assert.strictEqual(plan.lockState(lock, '2026-10-19T07:01:00Z').held, false);
    assert.strictEqual(plan.beginLock(lock, '2026-10-19T07:01:00Z', 12).ok, true);
    fs.unlinkSync(lock);
    fs.rmdirSync(dir);
  });

  await check('没有锁时 end 也不报错', () => {
    assert.strictEqual(plan.endLock('/tmp/definitely-no-such-loop.lock'), false);
  });

  /* ---------- 七、中途自适应微调（改计划要留痕） ---------- */

  const spec = (id, extra) => Object.assign({
    id,
    title: '发现的缺口',
    stage: 'S2',
    priority: 'P1',
    size: 'S',
    acceptance: '有断言',
    reason: '跑到一半发现计划里没有'
  }, extra || {});

  await check('add 新条目并写进 changelog', () => {
    const p = make([item('a')]);
    const got = plan.addItem(p, spec('new-one'), '2026-10-19T07:20:00Z');
    assert.strictEqual(got.status, 'todo');
    assert.deepStrictEqual(got.dependsOn, []);
    assert.strictEqual(p.items.length, 2);
    assert.strictEqual(p.changelog.length, 1);
    assert.strictEqual(p.changelog[0].action, 'add');
    assert.strictEqual(p.changelog[0].at, '2026-10-19T07:20:00Z');
  });

  await check('add 不写原因被拦住', () => {
    const p = make([item('a')]);
    assert.throws(() => plan.addItem(p, spec('n', { reason: '  ' })), /必须写 --reason/);
    assert.strictEqual(p.items.length, 1);
  });

  await check('add 重复 id 被拦住，指向 amend', () => {
    const p = make([item('a')]);
    assert.throws(() => plan.addItem(p, spec('a')), /已经有这条/);
  });

  await check('add 缺验收时不落盘（回滚干净）', () => {
    const p = make([item('a')]);
    assert.throws(() => plan.addItem(p, spec('bad', { acceptance: '' })), /不合规/);
    assert.strictEqual(p.items.length, 1);
    assert.strictEqual((p.changelog || []).length, 0);
  });

  await check('add 的新条目立刻能进可开工队列', () => {
    const p = make([item('a', { stage: 'S2' })]);
    plan.addItem(p, spec('hotfix', { stage: 'S1', priority: 'P0' }));
    assert.strictEqual(plan.ready(p)[0].id, 'hotfix');
  });

  await check('amend 改大小与优先级，并记下改了哪些字段', () => {
    const p = make([item('a')]);
    const got = plan.amendItem(p, 'a', { size: 'L', priority: 'P1' }, '比预计大', '2026-10-19T07:25:00Z');
    assert.strictEqual(got.size, 'L');
    assert.strictEqual(got.priority, 'P1');
    assert.strictEqual(got.adjustedAt, '2026-10-19T07:25:00Z');
    assert.deepStrictEqual(p.changelog[0].fields, ['size', 'priority']);
    assert.strictEqual(p.changelog[0].reason, '比预计大');
  });

  await check('amend 必须写原因，且不能改状态字段', () => {
    const p = make([item('a')]);
    assert.throws(() => plan.amendItem(p, 'a', { size: 'L' }, ''), /必须写 --reason/);
    assert.throws(() => plan.amendItem(p, 'a', { status: 'done' }, '想直接标完成'), /不能改这些字段/);
  });

  await check('amend 造成依赖成环时回滚，原值不变', () => {
    const p = make([item('a', { dependsOn: ['b'] }), item('b')]);
    assert.throws(() => plan.amendItem(p, 'b', { dependsOn: ['a'] }, '排错了'), /已回滚/);
    assert.deepStrictEqual(p.items[1].dependsOn, []);
  });

  await check('已做完的条目不让 amend，要求新开一条更正', () => {
    const p = make([item('a', { status: 'done', evidence: ['单元 1/1'] })]);
    assert.throws(() => plan.amendItem(p, 'a', { acceptance: '改口径' }, '写错了'), /新开一条更正/);
  });

  await check('changelog 缺原因会被 check 拦住', () => {
    const p = make([item('a')]);
    p.changelog = [{ action: 'amend', id: 'a', at: '2026-10-19T07:00:00Z' }];
    assert.ok(plan.validate(p).some((e) => e.includes('changelog') && e.includes('reason')),
      plan.validate(p).join(' / '));
  });

  await check('changelog 只留最近 50 条', () => {
    const p = make([item('a')]);
    for (let i = 0; i < 55; i++) plan.logChange(p, { action: 'amend', id: 'a', reason: 'r' + i });
    assert.strictEqual(p.changelog.length, 50);
    assert.strictEqual(p.changelog[49].reason, 'r54');
  });

  return results;
}

module.exports = { run };
