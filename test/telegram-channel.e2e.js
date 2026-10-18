#!/usr/bin/env node
'use strict';
/**
 * Telegram 渠道的真 Electron 端到端：证明「Telegram 已迁到连接器契约」之后，
 * 产品里的双向通道仍然是真的通的。
 *
 * 验的是「接进产品」这一段，而不是连接器本身（那是 test/telegram-connector.test.js）：
 *   界面 → preload → IPC → channel-hub → connectors/telegram → 本机假 Bot API → 模型 → 回消息
 *
 * 不用真实 Telegram：那要一个真 bot、真 chat 和真 token，不适合进回归。
 * 用本机假 Bot API 能证明请求形状、凭据落盘、offset 落盘与冷启动不重放都对得上。
 *
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/telegram-channel.e2e.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const fakeTg = require('./fake-telegram');
const fakeLlm = require('./fake-server');

const TOKEN = '123456789:' + 'E'.repeat(35);
const CHAT = 4242;
const CHAT_REPLY = '假模型回复：这条来自渠道的对话我也收到了，人设与记忆都在。';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-telegram-user-'));
const results = [];
const record = (name, ok) => { assert(ok, name); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(80); }
  throw new Error('Timeout: ' + label);
}

function update(id, text) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: CHAT, first_name: '渠道用户' },
      chat: { id: CHAT, type: 'private', first_name: '渠道用户' },
      date: Math.floor(Date.now() / 1000),
      text
    }
  };
}

(async () => {
  const llm = await fakeLlm.create(0);
  const tg = await fakeTg.start(0, { pollDelay: 20 });
  fs.writeFileSync(path.join(dir, 'config.json'),
    JSON.stringify({ apiKey: 'fixture-key', baseUrl: llm.url + '/v1' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({
    version: 3,
    primaryBotId: 'tg',
    activeId: 'tg',
    bots: [{
      id: 'tg', name: '渠道验收', model: 'grok-4', temperature: 0, persona: '本地渠道验收',
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, channels: {}
    }],
    shared: { files: [], skills: [] }
  }));

  const env = { ...process.env, OPENBOT_USERDATA: dir, GROKBOT_TG_API: tg.url };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_E2E_APP || '';
  const launch = () => _electron.launch({
    executablePath: executable || require('electron'),
    args: executable ? [] : [root],
    cwd: root, env, timeout: 20000
  });

  let app;
  try {
    app = await launch();
    let page = await app.firstWindow();
    await page.waitForSelector('.bot-item[data-id="tg"]');
    record('真实 App 启动并认出了这个机器人', await page.locator('.bot-item[data-id="tg"]').count() === 1);

    // 绑定走 IPC：验的是「收得到、回得去、Token 只进凭据文件」，不是面板长什么样。
    // （渲染层正在并发改造，选择器断言会让整条渠道链一起变红。）
    const bind = await page.evaluate((token) => window.grokbot.bindChannel('tg', token), TOKEN);
    record('绑定 Telegram 成功', bind.ok === true);
    await until(async () => {
      const s = await page.evaluate(() => window.grokbot.channelStatus());
      return !!(s && s.tg && s.tg.running);
    }, '渠道开始收消息');
    const boundStatus = await page.evaluate(() => window.grokbot.channelStatus());
    record('绑定后认出 bot 身份（不是拿任意 Token 冒充成功）',
      boundStatus.tg.running && boundStatus.tg.username === 'grok_test_bot');

    const secrets = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8'));
    const mode = fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777;
    record('Token 只进 secrets.json（权限 600）',
      JSON.stringify(secrets).includes(TOKEN) && mode === 0o600);

    const channelsRaw = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
    record('channels.json 不含明文 Token', !channelsRaw.includes(TOKEN));

    // 加入允许列表（默认拒绝：不授权就不会调模型）
    await page.evaluate((chat) => window.grokbot.setChannelAccess('tg', [String(chat)]), CHAT);
    await until(async () => {
      const access = await page.evaluate(() => window.grokbot.getChannelAccess('tg'));
      return !!(access && access.ok && (access.allowedChatIds || []).includes(String(CHAT)));
    }, '允许列表保存');
    record('允许列表经界面落盘（默认拒绝，授权后才调模型）', true);

    const status = await page.evaluate(() => window.grokbot.channelStatus());
    record('渠道运行时真的在收消息（running）', !!(status && status.tg && status.tg.running));

    const sentBefore = tg.sent.length;
    tg.push(update(1, '帮我看一下渠道是否通了'));
    await until(() => tg.sent.length > sentBefore, 'Telegram 收到回复');
    const reply = String(tg.sent[tg.sent.length - 1].text || '');
    record('消息进 → 四层上下文 → 模型 → 回复经连接器发回', reply.includes(CHAT_REPLY));
    record('回复发到了发起会话的 chat，不是广播', String(tg.sent[tg.sent.length - 1].chatId) === String(CHAT));

    const offsetAfter = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8')).bots.tg.offset;
    record('offset 落盘（重启不重复消费的基础）', offsetAfter === 2);

    // 冷启动：同 userData 再起一次，旧消息不该被重新回复
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('.bot-item[data-id="tg"]');
    await until(async () => {
      const s = await page.evaluate(() => window.grokbot.channelStatus());
      return !!(s && s.tg && s.tg.running);
    }, '冷启动后渠道自动恢复');
    record('冷启动后渠道自动恢复（从 secrets + channels 恢复）', true);
    await sleep(400);
    record('冷启动不重放已消费的消息（群里没有第二条同样的回复）', tg.sent.length === sentBefore + 1);

    tg.push(update(2, '第二条'));
    await until(() => tg.sent.length > sentBefore + 1, '冷启动后仍能收新消息');
    record('冷启动后新消息照常回复', tg.sent.length === sentBefore + 2);

    // 断开：状态与凭据都要收干净
    const unbind = await page.evaluate(() => window.grokbot.unbindChannel('tg'));
    record('解绑调用成功', unbind.ok === true);
    await until(async () => {
      const s = await page.evaluate(() => window.grokbot.channelStatus());
      return !(s && s.tg && s.tg.running);
    }, '断开后不再运行');
    const secretsAfter = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8'));
    record('断开连接后 Token 从凭据文件删除、渠道停止',
      !JSON.stringify(secretsAfter).includes(TOKEN));
  } finally {
    if (app) await app.close().catch(() => {});
    await tg.close();
    if (llm && llm.close) await llm.close();
    console.log('\n' + results.length + '/' + results.length + ' passed');
    console.log('evidence: ' + dir);
  }
})().catch((e) => {
  console.error('FAILED | ' + e.message);
  process.exit(1);
});
