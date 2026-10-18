#!/usr/bin/env node
'use strict';
/**
 * 第一屏（零机器人）的真 Electron 端到端。
 *
 * 要证的是四件事，每件都能在界面上看见：
 *   1. 用户把机器人删光以后，重启**不会偷偷种一个回来**（以前会复活「我的 OpenBot」）；
 *   2. 空的时候给出就绪清单：接模型 / 建机器人 / 渠道（可选），并且说清还差几步；
 *   3. 「建立主机器人」预填名字与人设，建完就是主机器人（primaryBotId 落盘）；
 *   4. 没 Key 时界面说「先在右侧接入模型」，并给一个能点的入口，不假装能回答。
 *
 * 不起假模型（本用例不需要调用模型）；不联网、不花 token：
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/onboarding.e2e.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const results = [];
const record = (name, ok) => { assert(ok, name); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(120); }
  throw new Error('Timeout: ' + label);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-onboarding-'));
  // 现场 1：有数据文件、但一个机器人都没有 —— 这正是「用户把机器人删光了」
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({
    version: 3, bots: [], activeId: null, primaryBotId: null,
    view: 'chat', shared: { files: [], skills: [] }
  }));
  // 没有 config.json：也就没有 Key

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
    await page.waitForSelector('#onboarding');

    /* ---------- 一、空态是「真的空」，不是偷偷种回来的 ---------- */
    record('删光机器人后重启：侧栏没有机器人', (await page.locator('.bot-item').count()) === 0);
    record('删光机器人后重启：bots.json 里仍是 0 个（没偷偷种回来）', (readJson('bots.json').bots || []).length === 0);
    record('空的时候工作区不显示，第一屏卡片出现',
      (await page.locator('#onboarding').isVisible()) && (await page.locator('#workspace').isHidden()));

    /* ---------- 二、清单说的都是「确实知道的事」 ---------- */
    const headline = await page.locator('#ob-headline').innerText();
    record('标题是「先把主机器人立起来」', headline === '先把主机器人立起来');
    record('三步都在：接模型 / 建机器人 / 接渠道', (await page.locator('#ob-steps .ob-step').count()) === 3);
    const modelStep = page.locator('.ob-step[data-step="model"]');
    record('模型这步标为「下一步」，并说还没有 Key',
      (await modelStep.getAttribute('data-done')) === 'false' &&
      (await modelStep.locator('.ob-flag').innerText()) === '下一步' &&
      (await modelStep.innerText()).includes('还没有 Key'));
    record('渠道这步标「可选」：没接渠道不算差一步',
      (await page.locator('.ob-step[data-step="channel"] .ob-flag').innerText()) === '可选');
    const sub = await page.locator('#ob-subline').innerText();
    record('副标题交代「第一个机器人就是主机器人」', sub.includes('第一个机器人就是主机器人'));
    const body = await page.locator('#onboarding').innerText();
    record('全卡没有一个字说「已验证能连通」', !/已验证|连通正常|可以正常使用/.test(body));
    await page.screenshot({ path: path.join(root, 'docs', 'app-onboarding.png') });

    /* ---------- 三、点「填一个 API Key」能真的打开到模型设置 ---------- */
    await page.click('.ob-step[data-step="model"] [data-ob-action="open-model"]');
    await page.waitForSelector('#set-mask:not(.hidden)');
    record('「填一个 API Key」打开设置（模型接入段）', await page.locator('#set-mask').isVisible());
    await page.click('#set-close');
    await page.waitForSelector('#set-mask.hidden', { state: 'hidden' });

    /* ---------- 四、建立主机器人：预填、落盘、标记主 bot ---------- */
    await page.click('.ob-step[data-step="bot"] [data-ob-action="create-bot"]');
    await page.waitForSelector('#modal-mask:not(.hidden)');
    record('建主机器人时弹窗标题就说「建立主机器人」', (await page.locator('#new-bot-title').innerText()) === '建立主机器人');
    record('名字预填「主机器人」（可改）', (await page.locator('#m-name').inputValue()) === '主机器人');
    record('人设预填了一段可用的默认值', (await page.locator('#m-persona').inputValue()).length > 10);
    record('弹窗里写明它会成为主机器人',
      (await page.locator('#new-bot-sub').innerText()).includes('第一个机器人就是主机器人'));

    await page.click('#m-create');
    await page.waitForSelector('.bot-item');
    const bots = readJson('bots.json').bots;
    record('建完落盘一个机器人', bots.length === 1);
    record('它在侧栏带「主 bot」标记',
      (await page.locator('.bot-item .primary-mark').count()) === 1);
    record('primaryBotId 指向它（不是等下次启动才对）',
      readJson('bots.json').primaryBotId === bots[0].id);
    record('卡片消失，工作区出现',
      (await page.locator('#onboarding').isHidden()) && (await page.locator('#workspace').isVisible()));

    /* ---------- 五、没有 Key：界面说清缺什么，并给入口 ---------- */
    const hint = await page.locator('#messages').innerText();
    record('聊天区直说「先接入模型」，没有编造回答', hint.includes('接入模型') || hint.includes('接入本机智能体'));
    record('并且给了一个能点的设置入口', (await page.locator('#messages [data-action="setup"]').count()) === 1);

    /* ---------- 六、清单在「有机器人没 Key」时的口径 ---------- */
    const after = await page.evaluate(() => window.grokbot.onboardingReadiness());
    const stepOf = (id) => after.steps.filter((s) => s.id === id)[0];
    record('清单：机器人这步已完成', stepOf('bot').done === true);
    record('清单：模型这步仍未完成（没 Key 就不算）', stepOf('model').done === false);
    record('清单：还差 1 步，且 ready 为 false', after.remaining === 1 && after.ready === false);
    record('清单：标题改成「机器人建好了，但它还不会说话」',
      after.headline === '机器人建好了，但它还不会说话');

    /* ---------- 七、填了 Key 之后，模型这步才算完成 ---------- */
    await page.evaluate(() => window.grokbot.setConfig({ apiKey: 'e2e-key-onboarding', baseUrl: 'http://127.0.0.1:9/v1' }));
    const withKey = await page.evaluate(() => window.grokbot.onboardingReadiness());
    const modelStepAfter = withKey.steps.filter((s) => s.id === 'model')[0];
    record('填了 Key：模型这步完成', modelStepAfter.done === true);
    record('填了 Key：只说「已保存」，不说「验证通过」',
      modelStepAfter.detail.includes('已保存') && !/已验证|连通正常/.test(modelStepAfter.detail));
    record('两步齐了：ready 为 true 且没有下一步', withKey.ready === true && withKey.next === null);

    /* ---------- 八、再删光：当场回到第一屏 ---------- */
    await page.click('#toggle-config');            // 配置面板默认是收起的（安静界面）
    await page.waitForSelector('#config-panel:not(.collapsed)');
    await page.click('#inspector-danger-toggle');  // 「删除机器人」在折起来的分组里
    await page.waitForSelector('#btn-del', { state: 'visible' });
    await page.click('#config-panel #btn-del');
    await page.click('#del-yes');
    await until(async () => (await page.locator('#onboarding').isVisible()), '删光后回到第一屏');
    record('删光最后一个机器人：第一屏立刻回来', await page.locator('#onboarding').isVisible());
    // 界面先空，落盘是 300ms 防抖之后的事：等主进程也变成 0 个再问清单
    await until(async () => (readJson('bots.json').bots || []).length === 0, '删除落盘');
    record('删光后 bots.json 也是空的（不是只在界面上没了）', (readJson('bots.json').bots || []).length === 0);
    await until(async () => (await page.evaluate(() => window.grokbot.loadState())).bots.length === 0, '主进程状态清空');
    const empty = await page.evaluate(() => window.grokbot.onboardingReadiness());
    record('删光后清单只剩「建机器人」一步（Key 还在，不能让它重新变回待做）',
      empty.remaining === 1 && empty.next.id === 'bot' &&
      empty.steps.filter((s) => s.id === 'model')[0].done === true);

    await app.close();
    app = null;

    /* ---------- 九、重启仍然是空态（不回滚、不复活） ---------- */
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('#onboarding');
    record('重启后仍是空态：没有机器人复活',
      (await page.locator('.bot-item').count()) === 0 &&
      (await page.locator('#onboarding').isVisible()));

    console.log('\n' + results.length + '/' + results.length + ' passed');
  } catch (e) {
    console.error('FAIL | ' + (e && e.message));
    console.error(e && e.stack);
    console.log('\n' + results.length + ' passed before failure');
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
  }
})();
