/** Telegram 客户端测试：本地假 Bot API，不联网 */
'use strict';

const assert = require('assert');
const tg = require('../src/telegram');
const fake = require('./fake-telegram');

const TOKEN = '123456789:' + 'A'.repeat(35);

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  const s = await fake.start(0, { pollDelay: 5 });
  const opts = { apiBase: s.url };

  await check('getMe 换到 bot 身份（username）', async () => {
    const me = await tg.getMe(TOKEN, opts);
    assert.strictEqual(me.username, 'grok_test_bot');
    assert.ok(me.id > 0);
  });

  await check('无效 Token 翻成人话（不是 Unauthorized）', async () => {
    let err = null;
    try { await tg.getMe('bad', opts); } catch (e) { err = e; }
    assert.ok(err, '应该抛错');
    assert.ok(/Token 无效/.test(err.message), err.message);
    assert.strictEqual(err.status, 401);
  });

  await check('空 Token 直接拒绝，不发请求', async () => {
    let err = null;
    const before = s.countOf('getMe');
    try { await tg.getMe('', opts); } catch (e) { err = e; }
    assert.ok(err && /还没填/.test(err.message), err && err.message);
    assert.strictEqual(s.countOf('getMe'), before);
  });

  await check('getUpdates 带上 offset 与 timeout', async () => {
    s.push({ update_id: 5, message: { message_id: 5, chat: { id: 1 }, text: 'hi' } });
    const ups = await tg.getUpdates(TOKEN, { offset: 0, timeout: 1, apiBase: s.url });
    assert.strictEqual(ups.length, 1);
    assert.strictEqual(ups[0].update_id, 5);
    const call = s.calls[s.calls.length - 1];
    assert.strictEqual(call.method, 'getUpdates');
    assert.strictEqual(call.params.timeout, 1);
  });

  await check('offset 生效：已确认的消息不再回来', async () => {
    const ups = await tg.getUpdates(TOKEN, { offset: 6, timeout: 1, apiBase: s.url });
    assert.strictEqual(ups.length, 0);
  });

  await check('sendMessage 提交 chat_id 与正文', async () => {
    await tg.sendMessage(TOKEN, 4242, '收到，我记下了。', opts);
    const rec = s.sent[s.sent.length - 1];
    assert.strictEqual(String(rec.chatId), '4242');
    assert.strictEqual(rec.text, '收到，我记下了。');
  });

  await check('超长回复自动分段（不触发 Telegram 4096 上限）', async () => {
    const before = s.sent.length;
    const long = ('这是一段很长的回复，用来验证分段逻辑是否正确。\n').repeat(200);
    await tg.sendMessage(TOKEN, 4242, long, opts);
    const parts = s.sent.slice(before);
    assert.ok(parts.length >= 2, '只发了 ' + parts.length + ' 段');
    parts.forEach((p) => assert.ok(p.text.length <= tg.MAX_MESSAGE, '单段过长：' + p.text.length));
    assert.strictEqual(parts.map((p) => p.text).join('').replace(/\n/g, ''), long.replace(/\n/g, ''));
  });

  await check('split：短文本不分段、空文本返回空数组', async () => {
    assert.deepStrictEqual(tg.split('短文本'), ['短文本']);
    assert.deepStrictEqual(tg.split(''), []);
    assert.deepStrictEqual(tg.split(null), []);
  });

  await check('sendChatAction 正常返回 true', async () => {
    const ok = await tg.sendChatAction(TOKEN, 4242, 'typing', opts);
    assert.strictEqual(ok, true);
    assert.strictEqual(s.actions.length >= 1, true);
  });

  await check('连不上 Telegram 时是中文网络错误', async () => {
    let err = null;
    try { await tg.getMe(TOKEN, { apiBase: 'http://127.0.0.1:65533' }); } catch (e) { err = e; }
    assert.ok(err, '应该抛错');
    assert.ok(/连不上|网络|超时/.test(err.message), err.message);
    assert.ok(!/fetch failed/.test(err.message), '不该是裸的 fetch failed');
  });

  await check('受限端口（bad port）也有中文说法', async () => {
    let err = null;
    try { await tg.getMe(TOKEN, { apiBase: 'http://127.0.0.1:1' }); } catch (e) { err = e; }
    assert.ok(err && !/fetch failed/.test(err.message), err && err.message);
    assert.ok(/端口/.test(err.message), err.message);
  });

  await s.close();
  return results;
}

module.exports = { run };
