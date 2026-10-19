#!/usr/bin/env node
'use strict';
/**
 * 主 bot 控制台的真 Electron 端到端。
 *
 * 验的不是「这行长什么样」，而是**这行的数字是不是真的**：
 *   1. 只在主 bot 的会话里出现，换到别人的会话就消失；
 *   2. 数字来自主进程（IPC 读到的事实与界面上显示的一致），不是渲染层拿快照凑的；
 *   3. 没有渠道时写 0（事实），拿不到时写「未知」（不作为），两者不混；
 *   4. 真派一发单，在跑的数字立刻从 0 变 1。
 *
 * 跑法：
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/primary-console.e2e.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const results = [];
const record = (name, ok, detail) => { assert(ok, name + (detail ? '：' + detail : '')); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return true; await sleep(120); }
  throw new Error('Timeout: ' + label);
}

function writeFixtureAgent(dir) {
  const file = path.join(dir, 'fixture-console-worker');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    'if (process.argv.includes("--version")) { console.log("fixture 1.0"); process.exit(0); }',
    'let raw = "";',
    'process.stdin.on("data", (c) => { raw += c; });',
    'process.stdin.on("end", () => {',
    '  setTimeout(() => {',
    '    console.log("## 结论");',
    '    console.log("CONSOLE_DISPATCH_OK " + String(raw).length);',
    '  }, 1600);',
    '});',
    ''
  ].join('\n'), { mode: 0o700 });
  return file;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-console-user-'));
  const fixture = writeFixtureAgent(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: '', baseUrl: '' }));

  const env = { ...process.env, OPENBOT_USERDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_APP_BIN || '';
  const launch = () => _electron.launch({
    executablePath: executable || require('electron'),
    args: executable ? [] : [root],
    cwd: root, env, timeout: 20000
  });

  let app;
  try {
    app = await launch();
    const page = await app.firstWindow();
    await page.waitForSelector('.bot-item');

    await app.evaluate(({ app: electronApp }, bin) => {
      const load = process.mainModule ? process.mainModule.require.bind(process.mainModule)
        : process.getBuiltinModule('module').createRequire(electronApp.getAppPath() + '/package.json');
      load(electronApp.getAppPath() + '/src/agents').CATALOG.push({ id: 'fixture-console-worker', name: '控制台测试执行器', bin, cli: { args: [], stdin: true } });
    }, fixture);

    // 造一个第二个机器人并设为唯一的主 bot（它才是「主」）
    const primaryId = 'bot_console_primary';
    let live = await page.evaluate(() => window.grokbot.loadState());
    const base = live.bots[0];
    let hasPrimary = false;
    for (let i = 0; i < 6 && !hasPrimary; i++) {
      const cur = await page.evaluate(() => window.grokbot.loadState());
      const bots = cur.bots.some((b) => b.id === primaryId)
        ? cur.bots
        : cur.bots.concat([{ ...base, id: primaryId, name: '主 bot', messages: [], files: [], summary: null, channels: {} }]);
      const r = await page.evaluate(([s, bs, pid]) => window.grokbot.saveState({ ...s, bots: bs, primaryBotId: pid }), [cur, bots, primaryId]);
      assert.equal(r.ok, true, '保存两个机器人失败');
      await sleep(200);
      hasPrimary = (await page.evaluate(() => window.grokbot.loadState())).bots.some((b) => b.id === primaryId);
    }
    const setPrimary = await page.evaluate((id) => window.grokbot.primarySet(id), primaryId);
    assert.equal(setPrimary.primaryBotId, primaryId, '主 bot 没切成新机器人');

    // 进主 bot 的对话
    await page.click('.bot-item[data-id="' + primaryId + '"]');
    await until(async () => (await page.evaluate(() => document.getElementById('primary-console').classList.contains('hidden'))) === false, '主 bot 会话里出现控制台');
    await until(async () => (await page.evaluate(() => document.getElementById('primary-console').textContent)).indexOf('机器人') >= 0, '控制台画出内容');

    const cells = () => page.evaluate(() => Array.prototype.map.call(
      document.querySelectorAll('#primary-console .pc-cell'),
      (el) => ({
        label: (el.querySelector('.pc-label') || {}).textContent || '',
        value: (el.querySelector('.pc-num') || {}).textContent || '',
        unit: (el.querySelector('.pc-unit') || {}).textContent || '',
        unknown: el.classList.contains('unknown')
      })
    ));

    // ---- 1. 数字与主进程说的一致 ----
    const facts = (await page.evaluate(() => window.grokbot.primaryConsole())).facts;
    const c1 = await cells();
    record('控制台有三格：机器人 / 派单在跑 / 渠道在线',
      c1.length === 3 && c1[0].label === '机器人' && c1[1].label === '派单在跑' && c1[2].label === '渠道在线');
    record('机器人数量 = 主进程事实（不是界面自己数的）',
      c1[0].value === String(facts.bots) && facts.bots === 2, '界面 ' + c1[0].value + ' / 事实 ' + facts.bots);
    record('没有渠道时写 0（这是事实，不是「不知道」）',
      facts.channels === 0 && c1[2].value === '0' && c1[2].unknown === false);
    record('没有派单时写 0', facts.running === 0 && c1[1].value === '0' && c1[1].unknown === false);

    // ---- 2. 换到非主 bot 的会话 → 这条消失 ----
    const otherId = (await page.evaluate(() => window.grokbot.loadState())).bots.find((b) => b.id !== primaryId).id;
    await page.click('.bot-item[data-id="' + otherId + '"]');
    await until(async () => await page.evaluate(() => document.getElementById('primary-console').classList.contains('hidden')), '离开主 bot 后控制台收起');
    record('只在主 bot 的会话里出现（别人的会话不画它）', true);

    await page.click('.bot-item[data-id="' + primaryId + '"]');
    await until(async () => (await page.evaluate(() => document.getElementById('primary-console').textContent)).indexOf('机器人') >= 0, '回到主 bot 后控制台回来');

    // 「拿不到就写未知」这条走 test/smoke-web.js：真机里 window.grokbot 是 contextBridge 暴露的
    // 冻结对象，改不动（也不该能改），没法在真 Electron 里伪造一次读失败；浏览器冒烟的 bridge
    // 是普通对象，能在那里把 IPC 换成一堆 null，验的是同一段界面代码。


    // ---- 4. 真派一发单：在跑的数字从 0 变 1 ----
    const dispatched = await page.evaluate((id) => window.grokbot.dispatchTask({
      botId: id, agentId: 'fixture-console-worker', title: '控制台在跑计数', instruction: '随便跑一会儿，让控制台看见 1 个在跑'
    }), primaryId);
    record('派单真的发出去了', dispatched.ok === true, dispatched.message);
    await until(async () => {
      const f = (await page.evaluate(() => window.grokbot.primaryConsole())).facts;
      return f.running === 1;
    }, '主进程事实里出现 1 个在跑');
    await until(async () => (await cells())[1].value === '1', '界面显示 1 个派单在跑');
    const cRun = await cells();
    record('在跑的数字跟着主进程变（0 → 1）', cRun[1].value === '1' && cRun[1].unknown === false);
    const toneBusy = await page.evaluate(() => document.getElementById('primary-console').dataset.tone);
    record('有事在跑时状态是 busy', toneBusy === 'busy');

    // 跑完回到 0：控制台不是「发出去就永远 1」
    await until(async () => {
      const f = (await page.evaluate(() => window.grokbot.primaryConsole())).facts;
      return f.running === 0;
    }, '派单跑完后事实回到 0', 40000);
    await until(async () => (await cells())[1].value === '0', '界面回到 0');
    record('派单跑完后数字回到 0（不是停在历史值）', true);
  } finally {
    if (app) await app.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n' + results.length + ' passed');
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
