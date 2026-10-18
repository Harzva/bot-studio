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

  await check('真实计划的下一条是 P0，且候选不越过 P0', () => {
    const real = plan.load();
    const pick = plan.next(real, 3);
    assert.ok(pick.top, '没有可开工的条目');
    assert.strictEqual(pick.top.priority, 'P0');
    pick.candidates.forEach((c) => assert.strictEqual(c.priority, 'P0'));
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

  return results;
}

module.exports = { run };
