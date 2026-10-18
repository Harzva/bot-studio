/**
 * 推送重投队列。
 *
 * 重点不是「能重试」，而是「重试不会失控」：不会因为一次失败在同一拍里连撞、
 * 不会永远重试半年前的任务、不会重启后把 attempts 清零变成死循环、不会同一结论刷屏。
 */
'use strict';

const assert = require('assert');
const outbox = require('../src/push-outbox');

const T0 = 1700000000000;

function item(patch) {
  return Object.assign({ botId: 'bot_a', taskId: 'task_1', channel: 'webhook', target: 'https://x/y', text: '派单完成' }, patch || {});
}

async function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  check('入队即可投：新建的一条马上到期', () => {
    const r = outbox.add([], item(), T0);
    assert.equal(r.queue.length, 1);
    assert.equal(r.duplicate, false);
    assert.equal(r.queue[0].attempts, 0);
    assert.equal(outbox.next(r.queue, T0).taskId, 'task_1');
    assert.equal(outbox.pending(r.queue), 1);
  });

  check('空正文不入队（没什么可投的，别占位）', () => {
    const r = outbox.add([], item({ text: '   ' }), T0);
    assert.equal(r.queue.length, 0);
  });

  check('同一条任务同一出口只排一次：不会因为连点而刷屏', () => {
    const a = outbox.add([], item(), T0);
    const b = outbox.add(a.queue, item(), T0 + 1000);
    assert.equal(b.duplicate, true);
    assert.equal(b.queue.length, 1);
    // 换个出口算另一条（群推失败、用户又开了 Telegram，不是重复）
    const c = outbox.add(b.queue, item({ channel: 'telegram', target: '123' }), T0 + 2000);
    assert.equal(c.duplicate, false);
    assert.equal(c.queue.length, 2);
  });

  check('超过上限挤掉最旧的一条，并明确报出被丢的是哪条', () => {
    let q = [];
    for (let i = 0; i < outbox.LIMITS.items + 2; i += 1) {
      q = outbox.add(q, item({ taskId: 'task_' + i }), T0 + i).queue;
    }
    assert.equal(q.length, outbox.LIMITS.items);
    const r = outbox.add(q, item({ taskId: 'task_new' }), T0 + 999);
    assert.equal(r.queue.length, outbox.LIMITS.items);
    assert.equal(r.dropped.length, 1);
    assert.equal(r.dropped[0].taskId, 'task_2', '被丢的应该是排在最前面那条');
  });

  check('失败按 5s → 15s → 1m 退避，不在同一拍里连撞', () => {
    let q = outbox.add([], item(), T0).queue;
    const id = q[0].id;
    let s = outbox.settle(q, id, { ok: false, message: '连不上' }, T0);
    assert.equal(s.dead, false);
    assert.equal(s.retryAt, T0 + 5000);
    assert.equal(s.entry.attempts, 1);
    assert.equal(outbox.next(s.queue, T0 + 1000), null, '退避期内不该被取出来');
    assert.equal(outbox.next(s.queue, T0 + 5001).id, id, '到点了要能取出来');

    s = outbox.settle(s.queue, id, { ok: false, message: '还是连不上' }, T0 + 5000);
    assert.equal(s.retryAt, T0 + 5000 + 15000);
    assert.equal(s.entry.attempts, 2);
    assert.equal(s.entry.lastError, '还是连不上', '原因要留下，人回来能看到为什么没送到');
  });

  check('重试到上限就认输（不再永远重试），并交回最后一条给人看', () => {
    let q = outbox.add([], item(), T0).queue;
    const id = q[0].id;
    let now = T0;
    let dead = false;
    let entry = null;
    for (let i = 0; i < outbox.LIMITS.attempts; i += 1) {
      const s = outbox.settle(q, id, { ok: false, message: '失败第 ' + (i + 1) + ' 次' }, now);
      q = s.queue;
      entry = s.entry;
      dead = s.dead;
      now = s.retryAt || now;
    }
    assert.equal(dead, true, '第 ' + outbox.LIMITS.attempts + ' 次失败后必须放弃');
    assert.equal(q.length, 0);
    assert.equal(entry.attempts, outbox.LIMITS.attempts);
    assert.ok(/失败第/.test(entry.lastError));
  });

  check('成功就出队，且不留下 pending', () => {
    let q = outbox.add([], item(), T0).queue;
    const s = outbox.settle(q, q[0].id, { ok: true }, T0 + 100);
    assert.equal(s.queue.length, 0);
    assert.equal(s.dead, false);
    assert.equal(outbox.pending(s.queue), 0);
  });

  check('落盘再读回来，退避与次数都还在（重启不清零 → 不会变死循环）', () => {
    let q = outbox.add([], item(), T0).queue;
    const id = q[0].id;
    q = outbox.settle(q, id, { ok: false, message: '断网' }, T0).queue;
    const revived = JSON.parse(JSON.stringify(q));
    assert.equal(revived[0].attempts, 1);
    assert.equal(revived[0].nextAt, T0 + 5000);
    assert.equal(outbox.next(revived, T0), null, '重启后也不该立刻重投');
    assert.equal(outbox.next(revived, T0 + 6000).id, id);
  });

  check('nextWake 给出下一次该醒的时间，定时器不必空转', () => {
    assert.equal(outbox.nextWake([], T0), 0);
    let q = outbox.add([], item(), T0).queue;
    q = outbox.settle(q, q[0].id, { ok: false }, T0).queue;
    assert.equal(outbox.nextWake(q, T0 + 1000), 4000);
    assert.equal(outbox.nextWake(q, T0 + 9000), 0, '已经过期就该立刻醒');
  });

  check('settle 一个不存在的 id 不炸（并发/重复调用要能容错）', () => {
    const s = outbox.settle([], 'nope', { ok: true }, T0);
    assert.deepEqual(s.queue, []);
    assert.equal(s.entry, null);
    assert.equal(s.dead, false);
  });

  check('错误原因太长要截断（写给日志看的，不是正文）', () => {
    let q = outbox.add([], item(), T0).queue;
    const s = outbox.settle(q, q[0].id, { ok: false, message: 'x'.repeat(500) }, T0);
    assert.ok(s.entry.lastError.length <= outbox.LIMITS.error + 1, '实际 ' + s.entry.lastError.length);
    assert.ok(/…$/.test(s.entry.lastError));
  });

  return results;
}

module.exports = { run };
