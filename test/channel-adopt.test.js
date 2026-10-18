/**
 * 渠道接管（主 bot 作为兜底接收者）：Token / 允许名单 / 会话怎么过去，
 * 接管不成时怎么退化，以及「主人没了但消息还在来」时消息去哪。
 *
 * 全部打本地假 Telegram + 假模型，不联网、不花 token。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ChannelHub } = require('../src/channel-hub');
const { Secrets } = require('../src/secrets');
const { Config } = require('../src/config');
const fakeLlm = require('./fake-server');
const fakeTg = require('./fake-telegram');

const TOKEN = '123456789:' + 'B'.repeat(35);
const OTHER_TOKEN = '987654321:' + 'C'.repeat(35);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeBot(id, name) {
  return {
    id,
    name: name || id,
    model: 'grok-4',
    temperature: 0.6,
    persona: '你是' + (name || id) + '，说话直接。',
    skills: [],
    memory: { profile: '', journal: [] },
    files: [],
    messages: [],
    summary: null,
    channels: { telegram: { connected: true } }
  };
}

function update(id, chatId, text) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: chatId, first_name: 'U' + chatId, username: 'u' + chatId },
      chat: { id: chatId, type: 'private', first_name: 'U' + chatId },
      date: Math.floor(Date.now() / 1000),
      text
    }
  };
}

async function waitFor(fn, label, ms) {
  const deadline = Date.now() + (ms || 5000);
  while (Date.now() < deadline) {
    let v = false;
    try { v = await fn(); } catch (e) {}
    if (v) return true;
    await sleep(40);
  }
  throw new Error('等待超时：' + (label || '条件未满足'));
}

function readChannels(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
}

async function withHub(fn) {
  const llmSrv = await fakeLlm.create(0);
  const tgSrv = await fakeTg.start(0, { pollDelay: 5 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grokbot-adopt-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: 'adopt-key', baseUrl: llmSrv.url + '/v1' }));
  const config = new Config(dir);
  const secrets = new Secrets(dir);
  const state = { bots: [] };
  const hub = new ChannelHub({ dir, config, secrets, getState: () => state, tgApi: tgSrv.url });
  try {
    await fn({ dir, hub, secrets, state, tg: tgSrv });
  } finally {
    hub.stopAll();
    await tgSrv.close();
    await llmSrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('接管：Token、允许名单（并集）、会话、offset 一起过去，源记录清掉', async () => {
    await withHub(async ({ dir, hub, secrets, state }) => {
      secrets.set('bot_old', 'telegram', TOKEN);
      const src = hub.record('bot_old');
      src.offset = 77;
      src.info = { id: 1, username: 'old_bot', firstName: 'Old' };
      src.chats = { 4242: { chatId: 4242, title: '老会话', messages: [{ role: 'user', text: 'hi', ts: 1 }], updatedAt: 5 } };
      hub.setAccess('bot_old', ['4242']);
      hub.setAccess('bot_new', ['7777']);
      state.bots = [makeBot('bot_new', '新主 bot')];

      const r = hub.adopt('bot_old', 'bot_new');
      assert.strictEqual(r.ok, true, r.message || '接管失败');
      assert.strictEqual(secrets.get('bot_new', 'telegram'), TOKEN, 'Token 没搬到接管方');
      assert.strictEqual(secrets.get('bot_old', 'telegram'), '', '源机器人的 Token 没被清掉');
      const rec = hub.access('bot_new').allowedChatIds.sort();
      assert.deepStrictEqual(rec, ['4242', '7777'], '允许名单不是并集：' + rec.join(','));
      const st = hub.status('bot_new');
      assert.strictEqual(st.offset, 77, 'offset 没跟过来，接管后会重放旧消息');
      assert.ok(st.adoptedFrom && st.adoptedFrom.botId === 'bot_old', '没有留下接管来源');
      assert.strictEqual(st.chats, 1, '会话没合并过来');
      assert.ok(!readChannels(dir).bots.bot_old, 'cannels.json 里还留着源机器人');
    });
  });

  await check('接管后真的能用这个 Token 收到消息（不是只搬了字段）', async () => {
    await withHub(async ({ dir, hub, secrets, state, tg }) => {
      secrets.set('bot_old', 'telegram', TOKEN);
      hub.setAccess('bot_old', ['4242']);
      const target = makeBot('bot_new', '新主 bot');
      state.bots = [target];
      assert.strictEqual(hub.adopt('bot_old', 'bot_new').ok, true);
      hub.setAccess('bot_new', ['4242']);
      hub.sync(state.bots);
      await waitFor(() => tg.countOf('getUpdates') > 0, '接管方开始轮询');

      tg.push(update(100, 4242, '接管后第一句'));
      await waitFor(() => tg.sent.some((s) => String(s.chatId) === '4242'), '接管方回复了');
      const chat = hub.chats('bot_new', 5)[0];
      assert.ok(chat, '消息没进接管方的会话');
      // 身份来自这个 Token 本身：接管后接管方显示的应该是它，不是自己原来的
      assert.ok(hub.status('bot_new').username, '接管后没有渠道身份');
    });
  });

  await check('接管方自己已经绑了 Token：拒绝接管，双方凭据都不动', async () => {
    await withHub(async ({ hub, secrets, dir }) => {
      secrets.set('bot_old', 'telegram', TOKEN);
      secrets.set('bot_new', 'telegram', OTHER_TOKEN);
      const r = hub.adopt('bot_old', 'bot_new');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'E_TARGET_BOUND');
      assert.strictEqual(secrets.get('bot_old', 'telegram'), TOKEN);
      assert.strictEqual(secrets.get('bot_new', 'telegram'), OTHER_TOKEN, '接管方自己的 Token 被覆盖了');
      assert.ok(dir);
    });
  });

  await check('源机器人没有 Token：如实报「没东西可接管」', async () => {
    await withHub(async ({ hub }) => {
      const r = hub.adopt('bot_old', 'bot_new');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'E_NO_TOKEN');
    });
  });

  await check('不能把渠道接管给它自己', async () => {
    await withHub(async ({ hub, secrets }) => {
      secrets.set('bot_old', 'telegram', TOKEN);
      const r = hub.adopt('bot_old', 'bot_old');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'E_SAME');
    });
  });

  await check('释放：凭据与 channels.json 记录都清掉，不留看不见的 Token', async () => {
    await withHub(async ({ hub, secrets, dir }) => {
      secrets.set('bot_del', 'telegram', TOKEN);
      secrets.set('bot_del', 'webhook', 'https://example.com/hook?key=abc');
      hub.record('bot_del').allowedChatIds = ['4242'];
      const r = hub.releaseBot('bot_del');
      assert.strictEqual(r.ok, true);
      assert.deepStrictEqual(r.released.sort(), ['telegram', 'webhook']);
      assert.strictEqual(secrets.get('bot_del', 'telegram'), '');
      assert.strictEqual(secrets.get('bot_del', 'webhook'), '');
      assert.ok(!readChannels(dir).bots.bot_del, 'channels.json 里还留着已删机器人');
      const raw = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
      assert.strictEqual(raw.indexOf(TOKEN), -1, 'secrets.json 里还能搜到 Token');
    });
  });

  await check('释放一个从没绑过渠道的机器人：不报错，也不假装清了东西', async () => {
    await withHub(async ({ hub }) => {
      const r = hub.releaseBot('bot_none');
      assert.strictEqual(r.ok, true);
      assert.deepStrictEqual(r.released, []);
      assert.ok(/没有绑过渠道/.test(r.message));
    });
  });

  await check('主人没了但消息还在来：交给主 bot 应答，并按主 bot 记账', async () => {
    await withHub(async ({ hub, state }) => {
      state.bots = [makeBot('bot_primary', '主 bot')];
      hub.setAccess('bot_primary', ['4242']);
      const sent = [];
      const st = { stopped: false, controller: new AbortController(), conn: { send: async ({ text, to }) => { sent.push({ text, to }); return { ok: true }; } } };
      await hub._handleUpdate('bot_gone', st, update(1, 4242, '有人在吗'));

      assert.strictEqual(sent.length, 1, '没有回消息');
      const chat = hub.chats('bot_primary', 5)[0];
      assert.ok(chat, '消息没有记到主 bot 名下');
      assert.strictEqual(chat.adoptedFrom, 'bot_gone', '没有留下接管痕迹');
      assert.ok(chat.messages >= 2, '会话里没有「用户问 + 主 bot 答」两条：' + chat.messages);
      assert.ok(/假模型回复/.test(chat.last || ''), '主 bot 没有真的应答：' + chat.last);
    });
  });

  await check('主人没了、主 bot 也没被授权这个会话：明确说出来，不静默丢掉', async () => {
    await withHub(async ({ hub, state }) => {
      state.bots = [makeBot('bot_primary', '主 bot')];
      const sent = [];
      const st = { stopped: false, controller: new AbortController(), conn: { send: async ({ text, to }) => { sent.push({ text, to }); return { ok: true }; } } };
      await hub._handleUpdate('bot_gone', st, update(1, 4242, '有人在吗'));

      assert.strictEqual(sent.length, 1);
      assert.ok(/允许名单/.test(sent[0].text), '没有说明为什么没处理：' + sent[0].text);
      assert.strictEqual(hub.chats('bot_primary', 5).length, 0, '没授权却把消息记进了主 bot 的会话');
    });
  });

  await check('清算计划：接管优先；接管方已绑自己的 Token 时退化成释放，不留死凭据', async () => {
    await withHub(async ({ hub, secrets }) => {
      secrets.set('bot_old', 'telegram', TOKEN);
      secrets.set('bot_new', 'telegram', OTHER_TOKEN);
      hub.setAccess('bot_old', ['4242']);
      const out = hub.settleOrphans([{ botId: 'bot_old', name: '旧', action: 'adopt', to: 'bot_new' }]);
      assert.strictEqual(out.length, 1);
      assert.strictEqual(out[0].ok, true, '退化后还报失败：' + out[0].message);
      assert.strictEqual(out[0].action, 'release', '退化后动作还写着 adopt，界面会以为接管成功了');
      assert.ok(out[0].degraded, '没有留下退化原因');
      assert.ok(/接管失败/.test(out[0].message), '没有说清为什么没接管：' + out[0].message);
      assert.strictEqual(secrets.get('bot_old', 'telegram'), '', '源 Token 没被释放');
      assert.strictEqual(secrets.get('bot_new', 'telegram'), OTHER_TOKEN, '接管方自己的 Token 被动了');
    });
  });

  await check('清算计划：两个机器人绑着同一个 Token 时，第一个接管、第二个释放（不会两个都去抢）', async () => {
    await withHub(async ({ hub, secrets, state }) => {
      secrets.set('bot_a', 'telegram', TOKEN);
      secrets.set('bot_b', 'telegram', TOKEN);
      state.bots = [makeBot('bot_new', '主 bot')];
      const out = hub.settleOrphans([
        { botId: 'bot_a', action: 'adopt', to: 'bot_new' },
        { botId: 'bot_b', action: 'adopt', to: 'bot_new' }
      ]);
      assert.strictEqual(out[0].action, 'adopt');
      assert.strictEqual(out[0].ok, true, out[0].message);
      assert.strictEqual(secrets.get('bot_new', 'telegram'), TOKEN);
      assert.strictEqual(out[1].action, 'release', '第二个不该还标成接管');
      assert.strictEqual(out[1].ok, true, '第二个没走释放：' + out[1].message);
      assert.strictEqual(secrets.get('bot_b', 'telegram'), '', '第二个的 Token 还留着');
    });
  });

  await check('一个机器人都没有了：如实说「连接失效」，不假装能接', async () => {
    await withHub(async ({ hub, state }) => {
      state.bots = [];
      const sent = [];
      const st = { stopped: false, controller: new AbortController(), conn: { send: async ({ text, to }) => { sent.push({ text, to }); return { ok: true }; } } };
      await hub._handleUpdate('bot_gone', st, update(1, 4242, '有人在吗'));
      assert.strictEqual(sent.length, 1);
      assert.ok(/已经被删除/.test(sent[0].text));
    });
  });

  return results;
}

module.exports = { run };
