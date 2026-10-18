/**
 * 通知出口选择（群机器人 / Telegram 二选一）。
 *
 * 这一层的错法都很贵：推到已经解绑的群（用户以为收到了）、绕过允许名单把结论
 * 推给一个被禁掉的会话、两个出口同时开导致同一条结论响两次。所以每个分支都断。
 */
'use strict';

const assert = require('assert');
const route = require('../src/push-route');

function world(patch) {
  return Object.assign({ webhook: null, webhookUrl: '', telegram: null, telegramToken: false, allowedChatIds: [] }, patch || {});
}

const HOOK = { platform: 'wecom', name: '值班群', pushTasks: true };
const HOOK_URL = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc';

async function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  check('一个出口都没配：说 no-target，不装作能推', () => {
    const r = route.resolve(world());
    assert.equal(r.channel, '');
    assert.equal(r.reason, 'no-target');
    assert.deepEqual(r.candidates, []);
    assert.ok(route.describe(r), '界面不能用空字符串糊过去');
  });

  check('只绑了群：推到群，目标是 webhook 地址', () => {
    const r = route.resolve(world({ webhook: HOOK, webhookUrl: HOOK_URL }));
    assert.equal(r.channel, 'webhook');
    assert.equal(r.target, HOOK_URL);
    assert.equal(r.label, '值班群');
    assert.equal(r.reason, '');
  });

  check('群开关关掉、Telegram 开着：走 Telegram，而不是「没出口」', () => {
    const r = route.resolve(world({
      webhook: { platform: 'wecom', name: '值班群', pushTasks: false }, webhookUrl: HOOK_URL,
      telegram: { pushTasks: true, chatId: '123456789' }, telegramToken: true
    }));
    assert.equal(r.channel, 'telegram');
    assert.equal(r.target, '123456789');
    assert.deepEqual(r.candidates, ['telegram']);
  });

  check('两个都开：只推群一处（同一条结论不在两个地方各响一次）', () => {
    const r = route.resolve(world({
      webhook: HOOK, webhookUrl: HOOK_URL,
      telegram: { pushTasks: true, chatId: '123456789' }, telegramToken: true
    }));
    assert.equal(r.channel, 'webhook');
    assert.deepEqual(r.candidates, ['webhook', 'telegram'], '候选要如实列出，界面才能解释「Telegram 为什么没收到」');
  });

  check('两个都关：说 off，不是 no-target（用户是关了，不是没配）', () => {
    const r = route.resolve(world({
      webhook: { platform: 'wecom', pushTasks: false }, webhookUrl: HOOK_URL,
      telegram: { pushTasks: false, chatId: '123456789' }, telegramToken: true
    }));
    assert.equal(r.channel, '');
    assert.equal(r.reason, 'off');
  });

  check('绑着群但地址丢了：说 lost，要重新绑定（不能当成「你关掉了」）', () => {
    const r = route.resolve(world({ webhook: HOOK, webhookUrl: '' }));
    assert.equal(r.channel, '');
    assert.equal(r.reason, 'lost');
    assert.ok(/重新绑定/.test(route.describe(r)));
  });

  check('Telegram 目标不在允许名单里：不推，并指出被名单挡住', () => {
    const r = route.resolve(world({
      telegram: { pushTasks: true, chatId: '999' }, telegramToken: true, allowedChatIds: ['123456789']
    }));
    assert.equal(r.channel, '');
    assert.equal(r.blocked, 'blocked-chat');
    assert.ok(route.describe(r), '要有人话说明');
  });

  check('Telegram 允许名单为空时不拦（空名单 = 自己配的宽松模式，另有开关控制收消息）', () => {
    const r = route.resolve(world({ telegram: { pushTasks: true, chatId: '999' }, telegramToken: true, allowedChatIds: [] }));
    assert.equal(r.channel, 'telegram');
  });

  check('Telegram 有目标但 Token 丢了：说 lost', () => {
    const r = route.resolve(world({ telegram: { pushTasks: true, chatId: '123' }, telegramToken: false }));
    assert.equal(r.channel, '');
    assert.equal(r.reason, 'lost');
  });

  check('Telegram 开关开着但没选会话：no-target（不知道推给谁，不猜）', () => {
    const r = route.resolve(world({ telegram: { pushTasks: true, chatId: '' }, telegramToken: true }));
    assert.equal(r.channel, '');
    assert.equal(r.reason, 'no-target');
  });

  check('非法 chatId（非数字）直接判坏，不发出去等 400', () => {
    const r = route.resolve(world({ telegram: { pushTasks: true, chatId: 'abc' }, telegramToken: true }));
    assert.equal(r.channel, '');
    assert.equal(r.blocked, 'bad-chat');
  });

  check('选目标：显式配置优先，否则取最近活跃的那个会话', () => {
    const chats = [
      { chatId: '111', updatedAt: 1000 },
      { chatId: '-100222', updatedAt: 5000 },
      { chatId: 'abc', updatedAt: 9000 }        // 脏数据不该被选中
    ];
    assert.equal(route.pickTelegramTarget(chats, '111'), '111');
    assert.equal(route.pickTelegramTarget(chats, ''), '-100222', '最近活跃的才算「最可能要看结果的人」');
    assert.equal(route.pickTelegramTarget(chats, 'zzz'), '-100222', '显式值非法就退回自动，不硬发');
    assert.equal(route.pickTelegramTarget([], ''), '', '没有会话时明说没有，不猜');
    assert.equal(route.pickTelegramTarget(null), '');
  });

  check('每种不推的原因都能翻译成人话', () => {
    ['no-target', 'off', 'lost'].forEach((reason) => {
      assert.ok(route.describe({ channel: '', reason }).length > 0, '缺少说明：' + reason);
    });
    assert.equal(route.describe({ channel: 'webhook', label: '值班群' }), '群机器人「值班群」');
    assert.equal(route.describe({ channel: 'telegram' }), 'Telegram');
  });

  return results;
}

module.exports = { run };
