#!/usr/bin/env node
'use strict';
/**
 * 主 bot 三条语义的真 Electron 端到端（A1）。
 *
 * 三条语义不是文案，是三个具体行为：
 *   1. 启动默认选中 —— activeId 指向一个不存在的机器人时，打开的是主 bot
 *   2. 派单默认调度者 —— 不填 botId 派单，活落在主 bot 名下（并标成兜底）
 *   3. 渠道消息兜底接收者 —— 删掉绑着 Telegram 的机器人，主 bot 接管并真的能应答
 *
 * 用的都是真进程、真文件、真轮询（假 Telegram + 假模型，不联网）：
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/primary-bot.e2e.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright-core');

const fakeTg = require('./fake-telegram');
const fakeLlm = require('./fake-server');

const root = path.resolve(__dirname, '..');
const results = [];
const record = (name, ok) => { assert(ok, name); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(120); }
  throw new Error('Timeout: ' + label);
}

const TOKEN = '123456789:' + 'B'.repeat(35);

function writeFixtureAgent(dir) {
  const file = path.join(dir, 'fixture-worker');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    'if (process.argv.includes("--version")) { console.log("fixture 1.0"); process.exit(0); }',
    'let raw = "";',
    'process.stdin.on("data", (c) => { raw += c; });',
    'process.stdin.on("end", () => {',
    '  console.log("## 结论");',
    '  console.log("FALLBACK_DISPATCH_OK 任务书 " + String(raw).length + " 字");',
    '});',
    ''
  ].join('\n'), { mode: 0o700 });
  return file;
}

function botUpdate(id, chatId, text) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: chatId, first_name: 'U', username: 'u' },
      chat: { id: chatId, type: 'private', first_name: 'U' },
      date: Math.floor(Date.now() / 1000),
      text
    }
  };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-primary-user-'));
  const tg = await fakeTg.start(0, { pollDelay: 10 });
  const llm = await fakeLlm.create(0);
  const fixture = writeFixtureAgent(dir);
  // 模型与 Telegram 都指向本机假服务：不花 token、不碰真实账号
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    apiKey: 'e2e-key', baseUrl: llm.url + '/v1', telegramApiBase: tg.url
  }));

  const env = { ...process.env, OPENBOT_USERDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_APP_BIN || '';
  const launch = () => _electron.launch({
    executablePath: executable || require('electron'),
    args: executable ? [] : [root],
    cwd: root, env, timeout: 20000
  });

  const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  let app;
  try {
    app = await launch();
    let page = await app.firstWindow();
    await page.waitForSelector('.bot-item');

    // 注入只存在这个测试进程里的执行器
    await app.evaluate(({ app: electronApp }, bin) => {
      const load = process.mainModule ? process.mainModule.require.bind(process.mainModule)
        : process.getBuiltinModule('module').createRequire(electronApp.getAppPath() + '/package.json');
      load(electronApp.getAppPath() + '/src/agents').CATALOG.push({ id: 'fixture-worker', name: '本机测试执行器', bin, cli: { args: [], stdin: true } });
    }, fixture);

    let live = await page.evaluate(() => window.grokbot.loadState());
    const first = live.bots[0];
    record('真实 App 启动，读到一个机器人', !!(first && first.id));

    // 造第二个机器人（克隆第一个，只换 id / 名字），并把它设成主 bot
    const primaryId = 'bot_primary';
    const clone = { ...first, id: primaryId, name: '主 bot', messages: [], files: [], summary: null, channels: {} };
    // 渲染层自己也有一份 state，可能在我们存盘后回存一次把新机器人冲掉；
    // 这里存到「读回来真的有它」为止（最多 6 次），避免和渲染层的写盘抢
    let hasPrimary = false;
    for (let i = 0; i < 6 && !hasPrimary; i++) {
      const cur = await page.evaluate(() => window.grokbot.loadState());
      const bots = cur.bots.some((b) => b.id === primaryId) ? cur.bots : cur.bots.concat([clone]);
      const r = await page.evaluate(([s, bs, pid]) => window.grokbot.saveState({ ...s, bots: bs, primaryBotId: pid }),
        [cur, bots, primaryId]);
      assert.strictEqual(r.ok, true, '保存两个机器人失败：' + (r.message || ''));
      await sleep(200);
      hasPrimary = (await page.evaluate(() => window.grokbot.loadState())).bots.some((b) => b.id === primaryId);
    }
    record('第二个机器人留在盘上（渲染层回存不会把它冲掉）', hasPrimary);
    const setPrimary = await page.evaluate((id) => window.grokbot.primarySet(id), primaryId);
    record('主 bot 换成新机器人（显式动作，不是猜的）', setPrimary.ok === true && setPrimary.primaryBotId === primaryId);

    // 给第一个机器人绑 Telegram：Token 只进 secrets.json
    const bound = await page.evaluate(([id, token]) => window.grokbot.bindChannel(id, token), [first.id, TOKEN]);
    record('老机器人绑上 Telegram（Token 只在主进程）', bound.ok === true, bound.message);
    await page.evaluate(([id]) => window.grokbot.setChannelAccess(id, ['4242']), [first.id]);

    // 界面绑定时会把 channels.telegram.connected 写进 bots.json，这里显式对齐
    live = await page.evaluate(() => window.grokbot.loadState());
    const withChannel = live.bots.map((b) => b.id === first.id
      ? { ...b, channels: { ...(b.channels || {}), telegram: { connected: true } } }
      : b);
    const chSaved = await page.evaluate(([s, bots]) => window.grokbot.saveState({ ...s, bots }), [live, withChannel]);
    assert.strictEqual(chSaved.ok, true, '保存渠道状态失败');

    // 冷启动前的证据：Token 属于老机器人
    let secrets = readJson('secrets.json');
    record('绑定后 Token 存在老机器人名下', secrets[first.id] && secrets[first.id].telegram === TOKEN);

    // ---- 语义 3：删掉绑着渠道的机器人 → 主 bot 接管 ----
    const delState = await page.evaluate(() => window.grokbot.loadState());
    const removals = delState.bots.filter((b) => b.id !== 'bot_primary');
    const afterDelete = await page.evaluate(([s, bots]) => window.grokbot.saveState({ ...s, bots, activeId: bots[0].id }),
      [delState, delState.bots.filter((b) => b.id === 'bot_primary')]);
    record('删除机器人成功', afterDelete.ok === true);
    const adopted = (afterDelete.channels || [])[0] || {};
    record('删除时把它的渠道交给主 bot（action=adopt）', adopted.action === 'adopt' && adopted.ok === true);
    record('清算结果里说清接管给谁', adopted.to === 'bot_primary' && adopted.botId === removals[0].id);
    record('删除的是绑过渠道的那个（不是没绑的）', removals.length === 1 && removals[0].id === first.id);

    secrets = readJson('secrets.json');
    const channels = readJson('channels.json');
    record('Token 搬到主 bot 名下，老机器人名下清空',
      secrets[primaryId] && secrets[primaryId].telegram === TOKEN && !secrets[first.id]);
    record('channels.json 里老机器人的记录没了', !channels.bots[first.id]);
    record('接管留下来源痕迹（adoptedFrom）',
      !!(channels.bots[primaryId].adoptedFrom && channels.bots[primaryId].adoptedFrom.botId === first.id));
    record('允许名单跟着过来（接管方没被授权就收不到消息）',
      (channels.bots[primaryId].allowedChatIds || []).includes('4242'));

    // hub.list() 是 { botId: status }，不是数组
    const status = await page.evaluate(() => window.grokbot.channelStatus());
    const primaryStatus = status[primaryId] || {};
    record('主 bot 的渠道真的跑起来了（不是只搬了字段）', primaryStatus.running === true);

    // ---- 有人还在那个会话里说话 → 主 bot 应答 ----
    tg.push(botUpdate(1, 4242, '原来的助手还在吗'));
    await until(() => tg.sent.some((s) => String(s.chatId) === '4242'), '主 bot 在那个会话里回复');
    const reply = tg.sent.find((s) => String(s.chatId) === '4242').text || '';
    record('接管后的会话由主 bot 应答（假模型真回了一条）', /假模型回复/.test(reply));
    const chats = await page.evaluate((id) => window.grokbot.channelChats(id), primaryId);
    // 会话级痕迹只在「主人没了、消息还在来」那条路径上打；这里验的是消息真的落在主 bot 名下
    record('消息记在主 bot 的会话里（问 + 答两条）',
      chats.length === 1 && String(chats[0].chatId) === '4242' && chats[0].messages >= 2);

    // ---- 语义 2：不填 botId 派单 → 主 bot 接活，task 上标成兜底 ----
    const botsNow = await page.evaluate(() => window.grokbot.loadState());
    const withAgent = botsNow.bots.map((b) => ({ ...b, agent: { id: 'fixture-worker', transport: 'cli' } }));
    await page.evaluate(([s, bots]) => window.grokbot.saveState({ ...s, bots }), [botsNow, withAgent]);
    const dispatched = await page.evaluate(() => window.grokbot.dispatchTask({ title: '没指定机器人', instruction: '确认这份活落在主 bot 名下' }));
    record('没填 botId 也能派单（按主 bot）', dispatched.ok === true);
    record('派单结果告诉调用方这是兜底派单', dispatched.fallback === true && dispatched.task.botId === primaryId);
    record('任务记录里 origin 是 primary-fallback', dispatched.task.origin === 'primary-fallback');
    const wrongBot = await page.evaluate(() => window.grokbot.dispatchTask({ botId: 'bot_gone', title: 'x', instruction: '不该被改派' }));
    record('指定了不存在的机器人：报错而不是悄悄改派', wrongBot.ok === false && /找不到这个机器人/.test(wrongBot.message));

    // ---- 语义 1：activeId 指向不存在的机器人时，启动落在主 bot ----
    await page.evaluate(() => window.grokbot.loadState().then((s) => window.grokbot.saveState({ ...s, activeId: 'bot_gone' })));
    const shifted = await page.evaluate(() => window.grokbot.loadState());
    record('启动默认选中：activeId 失效时落到主 bot', shifted.activeId === primaryId);

    // 删除后主进程把新状态推回界面：侧栏里被删的那个要消失，不能等下次刷新才没了
    await until(async () => await page.locator('.bot-item').count() === 1, '界面把删掉的机器人移除');
    record('界面跟着变了（侧栏只剩主 bot，不会把删掉的写回来）',
      (await page.evaluate(() => window.grokbot.loadState())).bots.length === 1);

    // ---- 冷启动：接管关系不丢，也不重放旧消息 ----
    const diskBots = readJson('bots.json').bots.map((b) => ({ id: b.id, tg: ((b.channels || {}).telegram || {}).connected }));
    record('盘上的主 bot 记着「渠道已连」（不然冷启动不会恢复轮询）', diskBots.length === 1 && diskBots[0].tg === true);
    const sentBefore = tg.sent.length;
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('.bot-item');
    await until(async () => {
      const list = await page.evaluate(() => window.grokbot.channelStatus());
      return (list[primaryId] || {}).running === true;
    }, '冷启动后主 bot 的渠道自动恢复');
    record('冷启动后接管关系还在（还显示来源）', (await page.evaluate(() => window.grokbot.loadState())).primaryBotId === primaryId);
    await sleep(800);
    record('冷启动不重放接管前的旧消息', tg.sent.length === sentBefore);
  } finally {
    if (app) await app.close().catch(() => {});
    await tg.close().catch(() => {});
    await llm.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n' + results.length + ' passed');
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
