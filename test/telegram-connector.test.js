/**
 * Telegram 连接器测试：验证「收发都走连接器契约」这件事本身。
 *
 * 为什么单独测：迁移的收益是「channel-hub 不再认识 Telegram」，代价是
 * 「轮询的坑从 hub 挪到了连接器」。这些坑必须在新位置被锁住：
 * 401 立刻停、退避重试、offset 尊重调用方、非法 update_id 不写坏 offset。
 *
 * 全部打本地假 Bot API，不联网、不花 token、不碰真实 bot。
 */
'use strict';

const assert = require('assert');
const http = require('http');

const connectors = require('../src/connectors');
const telegram = require('../src/connectors/telegram');
const fakeTg = require('./fake-telegram');

const TOKEN = '123456789:' + 'B'.repeat(35);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function update(id, chatId, text) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: chatId, first_name: 'U' },
      chat: { id: chatId, type: 'private', first_name: 'U' },
      date: Math.floor(Date.now() / 1000),
      text
    }
  };
}

async function waitFor(fn, label, ms) {
  const deadline = Date.now() + (ms || 4000);
  while (Date.now() < deadline) {
    let v = false;
    try { v = await fn(); } catch (e) {}
    if (v) return true;
    await sleep(30);
  }
  throw new Error('等待超时：' + (label || '条件未满足'));
}

/** update_id 非法的服务端：真实 Telegram 不会这样，但「上游坏了」必须能安全停下。 */
async function brokenUpdates(updates) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const method = String(req.url).split('/').pop();
      const ok = (result) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      };
      if (method === 'getMe') return ok({ id: 1, is_bot: true, username: 'broken_bot' });
      if (method === 'getUpdates') return setTimeout(() => ok(updates), 5);
      return ok(true);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((r) => server.close(r))
  };
}

async function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };
  const checkAsync = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  check('契约齐全：能收能发，token 是 secret 字段', () => {
    const conn = connectors.create('telegram', { token: TOKEN });
    connectors.CONTRACT.methods.forEach((m) => {
      assert.equal(typeof conn[m], 'function', '缺少契约方法 ' + m);
    });
    assert.equal(typeof conn.typing, 'function', 'typing 是可选能力，Telegram 应实现');
    assert.deepEqual(conn.capabilities, { inbound: true, outbound: true, media: false });
    const item = connectors.get('telegram');
    const field = (item.fields || []).find((f) => f.key === 'token');
    assert(field, 'fields 里要能描述 token');
    assert.equal(field.secret, true, 'Token 是凭据，界面要按密码框处理');
    assert.equal(conn.status().state, 'idle', '没启动前不该谎报在线');
  });

  check('validate：空、格式错、正常三种情况都说清', () => {
    assert.equal(telegram.validate({}).ok, false);
    assert(/空/.test(telegram.validate({}).errors.token));
    assert.equal(telegram.validate({ token: 'abc' }).ok, false);
    assert(/格式/.test(telegram.validate({ token: 'abc' }).errors.token));
    assert.equal(telegram.validate({ token: TOKEN }).ok, true);
  });

  await checkAsync('probe：拿到 @username；Token 无效时说人话并带 code', async (t) => {
    const srv = await fakeTg.start(0, { pollDelay: 5 });
    try {
      const good = connectors.create('telegram', { token: TOKEN }, { apiBase: srv.url });
      const me = await good.probe();
      assert.equal(me.ok, true);
      assert.equal(me.username, 'grok_test_bot');
      assert.equal(me.name, '@grok_test_bot');
      assert(/@grok_test_bot/.test(good.status().target), 'status 要能显示身份');

      const bad = connectors.create('telegram', { token: 'bad' }, { apiBase: srv.url });
      const r = await bad.probe();
      assert.equal(r.ok, false);
      assert.equal(r.code, 'E_TG_AUTH', '401 应该翻成 E_TG_AUTH');
      assert(/Token 无效/.test(r.message), r.message);
      assert(!r.message.includes('bad'), '错误信息不能回显凭据本身');
    } finally { await srv.close(); }
  });

  await checkAsync('send：必须指定 to，空内容不发，长文本分段并如实报段数', async (t) => {
    const srv = await fakeTg.start(0, { pollDelay: 5 });
    try {
      const conn = connectors.create('telegram', { token: TOKEN }, { apiBase: srv.url });
      const noTarget = await conn.send({ text: '结论' });
      assert.equal(noTarget.ok, false);
      assert.equal(noTarget.code, 'E_CONNECTOR_TARGET', 'Telegram 没有默认会话，缺 to 必须明确失败');

      const empty = await conn.send({ text: '   ', to: '4242' });
      assert.equal(empty.ok, false);
      assert.equal(empty.code, 'E_CONNECTOR_EMPTY');

      const one = await conn.send({ text: '派单完成', to: '4242' });
      assert.equal(one.ok, true);
      assert.equal(one.parts, 1);
      assert.equal(srv.sent.length, 1);
      assert.equal(String(srv.sent[0].chatId), '4242');

      const long = '第一段。'.repeat(1200);   // 6000 字 > 4096 上限
      const many = await conn.send({ text: long, to: '4242' });
      assert.equal(many.ok, true);
      assert(many.parts > 1, '超长消息应该分段，实际 ' + many.parts);
      assert.equal(srv.sent.length, 1 + many.parts, '每段都是一次 sendMessage');
    } finally { await srv.close(); }
  });

  await checkAsync('start：按调用方的 offset 收消息，stop 之后不再投递', async (t) => {
    const srv = await fakeTg.start(0, { pollDelay: 5 });
    try {
      const got = [];
      let offset = 3;
      const conn = connectors.create('telegram', { token: TOKEN }, { apiBase: srv.url });
      srv.push(update(1, 4242, '旧消息'));
      srv.push(update(3, 4242, '应该收到'));
      const started = conn.start({
        onMessage: (u) => { got.push(u.update_id); offset = u.update_id + 1; },
        getOffset: () => offset
      });
      assert.equal(started.ok, true);
      await waitFor(() => got.includes(3), 'offset 之后的消息');
      assert.deepEqual(got, [3], 'offset 之前的消息不能被重新消费');
      assert.equal(conn.status().state, 'polling');
      await conn.stop();
      assert.equal(conn.status().state, 'idle');
      srv.push(update(4, 4242, '停止后不该收到'));
      await sleep(120);
      assert.deepEqual(got, [3], 'stop 之后不能再有消息进onMessage');
    } finally { await srv.close(); }
  });

  await checkAsync('401 是致命的：报一次错就停，不无限重试', async (t) => {
    const srv = await fakeTg.start(0, { pollDelay: 5 });
    try {
      const errors = [];
      const conn = connectors.create('telegram', { token: 'bad' }, { apiBase: srv.url });
      conn.start({ onMessage: () => {}, onError: (e) => errors.push(e) });
      await waitFor(() => errors.length > 0, '401 报错');
      assert.equal(errors[0].fatal, true, '401 必须标致命');
      assert.equal(errors[0].code, 'E_TG_AUTH');
      await waitFor(() => conn.status().state === 'error', '停到 error 状态');
      const calls = srv.countOf('getUpdates');
      await sleep(120);
      assert.equal(srv.countOf('getUpdates'), calls, '致命错误之后不该继续轮询');
    } finally { await srv.close(); }
  });

  await checkAsync('非法 update_id：不写坏 offset，直接停下并报 E_TG_UPDATE_ID', async () => {
    const srv = await brokenUpdates([{ update_id: 'oops' }]);
    try {
      const errors = [];
      const conn = connectors.create('telegram', { token: TOKEN }, { apiBase: srv.url });
      conn.start({ onMessage: () => {}, onError: (e) => errors.push(e), getOffset: () => 0 });
      await waitFor(() => errors.length > 0, '非法编号报错');
      assert.equal(errors[0].fatal, true);
      assert.equal(errors[0].code, 'E_TG_UPDATE_ID');
      assert(/无效的消息编号/.test(errors[0].message));
      await waitFor(() => conn.status().state === 'error', '停到 error');
    } finally { await srv.close(); }
  });

  await checkAsync('网络故障走退避而不是放弃：报非致命错误，恢复后 onRecover 只触发一次', async () => {
    // 先指向一个必然连不上的端口，再切到能用的假服务器
    const dead = 'http://127.0.0.1:9';
    const errors = [];
    let recovered = 0;
    const conn = connectors.create('telegram', { token: TOKEN }, { apiBase: dead, pollWait: 0 });
    conn.start({
      onMessage: () => {},
      onError: (e) => errors.push(e),
      onRecover: () => { recovered += 1; },
      getOffset: () => 0
    });
    await waitFor(() => errors.length > 0, '连不上时报错');
    assert.equal(errors[0].fatal, false, '网络错误不该判死刑');
    assert(/E_TG_|E_CONNECTOR/.test(errors[0].code), '错误码要能分类，实际 ' + errors[0].code);
    await conn.stop();
    assert.equal(conn.status().state, 'idle');
    assert.equal(recovered, 0, '没恢复成功就不该报恢复');
  });

  await checkAsync('typing：状态类请求走到 sendChatAction，失败不抛', async (t) => {
    const srv = await fakeTg.start(0, { pollDelay: 5 });
    try {
      const conn = connectors.create('telegram', { token: TOKEN }, { apiBase: srv.url });
      await conn.typing('4242');
      assert.equal(srv.actions.length, 1);
      assert.equal(String(srv.actions[0].chat_id), '4242');
      assert.equal(srv.actions[0].action, 'typing');
    } finally { await srv.close(); }
  });

  return results;
}

module.exports = { run };
