#!/usr/bin/env node
'use strict';
/**
 * 侧栏分组的真 Electron 端到端。
 *
 * 浏览器冒烟用的是假桥（自己存自己的快照），所以它证明不了「主进程真的把分组写进了
 * bots.json 并在重启后还回来」。这个用例只做这件事，全部断言都落在真实落盘的文件上：
 *
 *   1. 有了分组，主 bot 仍在最上面、组头和组内顺序对；
 *   2. 收起一个组 = 写进 bots.json 的 collapsed，重启后还是收着的；
 *   3. 配置面板里的「分组」能把机器人换组，落盘的是 groupId；
 *   4. 删组只删组：组没了，三个机器人一个不少，全部回到未分组；
 *   5. 主 bot 那一栏是灰的（它不参与分组）。
 *
 * 不起假模型（本用例不调用模型）；不联网、不花 token：
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/sidebar-groups.e2e.js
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

function bot(id, name, extra) {
  return Object.assign({
    id, name, color: '#5b8cff', avatar: 'pal-peek', model: 'grok-4', temperature: 0.7,
    persona: '', toolsEnabled: false, groupId: null,
    channels: { telegram: { connected: false, token: '' } },
    messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null, createdAt: 1
  }, extra || {});
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-groups-'));
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({
    version: 3,
    bots: [
      bot('bot_p', '主 bot', { createdAt: 1 }),
      // bot_a 最近说过话，组内应该排在前面
      bot('bot_a', '写作助手', { groupId: 'g1', createdAt: 1, messages: [{ role: 'user', text: '写个标题', ts: 2000 }] }),
      bot('bot_b', '客服助手', { groupId: 'g1', createdAt: 1000 })
    ],
    groups: [{ id: 'g1', name: '工作', collapsed: false }],
    activeId: 'bot_p', primaryBotId: 'bot_p', configOpen: true, view: 'chat',
    shared: { files: [], skills: [] }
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
  const readState = () => JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'));
  const saved = (predicate) => until(() => { try { return predicate(readState()); } catch (e) { return false; } }, 'state not saved');

  let app;
  try {
    app = await launch();
    let page = await app.firstWindow();
    await page.waitForSelector('#bot-list .bot-item');

    /* ---------- 一、分组排版：主 bot 在最上面，组内按最近活跃 ---------- */
    record('主 bot 仍在第一个（分组不能把它挤下去）',
      (await page.locator('#bot-list .bot-item').first().getAttribute('data-id')) === 'bot_p');
    record('组头画出组名与数量', (await page.locator('.bot-group-head').innerText()).includes('工作') &&
      (await page.locator('.bot-group-head .gcount').innerText()) === '2');
    record('组内按最近活跃排序（说过话的在前）',
      (await page.locator('.bot-group-body .bot-item').evaluateAll((els) => els.map((e) => e.dataset.id).join(','))) === 'bot_a,bot_b');

    /* ---------- 二、收起 = 落盘，重启还在 ---------- */
    await page.locator('.bot-group-head').first().click();
    await page.waitForTimeout(150);
    record('点一下收起：组内机器人看不见了',
      (await page.locator('.bot-group').first().getAttribute('class')).includes('collapsed'));
    await saved((st) => st.groups && st.groups[0] && st.groups[0].collapsed === true);
    record('收起状态写进 bots.json（不是只存在界面里）',
      readState().groups[0].collapsed === true && readState().groups[0].name === '工作');

    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('#bot-list .bot-item');
    record('重启后分组还在，并且仍然是收着的',
      (await page.locator('.bot-group').count()) === 1 &&
      (await page.locator('.bot-group').first().getAttribute('class')).includes('collapsed'));

    /* ---------- 三、配置面板换组 ---------- */
    await page.locator('.bot-group-head').first().click();
    await page.waitForTimeout(150);
    await page.click('.bot-item[data-id="bot_b"]');
    if (await page.locator('#config-panel').isHidden()) await page.click('#toggle-config');
    await page.waitForTimeout(200);
    record('配置面板里「分组」读得到当前所属组', (await page.locator('#cfg-group').inputValue()) === 'g1');
    await page.selectOption('#cfg-group', '');
    await page.waitForTimeout(150);
    await saved((st) => st.bots.find((b) => b.id === 'bot_b').groupId === null);
    record('换成「未分组」后，bot_b 的 groupId 变成 null（真的落盘）', true);
    record('侧栏跟着变：组里只剩一个，bot_b 落到未分组那段',
      (await page.locator('.bot-group-head .gcount').innerText()) === '1' &&
      (await page.locator('.bot-group-body .bot-item').count()) === 1 &&
      (await page.locator('.bot-group-label').count()) === 1);
    await page.screenshot({ path: path.join(root, 'docs', 'app-groups-desktop.png') });

    /* ---------- 四、主 bot 不参与分组 ---------- */
    await page.click('.bot-item[data-id="bot_p"]');
    await page.waitForTimeout(200);
    record('主 bot 的「分组」是灰的，并写明原因',
      (await page.locator('#cfg-group').isDisabled()) &&
      /不参与分组/.test(await page.locator('#config-panel').innerText()));

    /* ---------- 五、删组只删组 ---------- */
    const before = await page.locator('.bot-item').count();
    await page.locator('.bot-group-head').first().hover();
    await page.locator('.bot-group').first().locator('.group-act[data-gact="delete"]').click();
    await page.waitForTimeout(200);
    await saved((st) => Array.isArray(st.groups) && st.groups.length === 0);
    record('删组后 bots.json 里没有分组了', readState().groups.length === 0);
    record('删组不删机器人：三个都还在，groupId 都清空',
      (await page.locator('.bot-item').count()) === before &&
      readState().bots.length === 3 &&
      readState().bots.every((b) => !b.groupId));
    record('组没了以后回到那时的普通列表：没有组头，也没有「未分组」标题',
      (await page.locator('.bot-group-head').count()) === 0 &&
      (await page.locator('.bot-group-label').count()) === 0);

    /* ---------- 六、再建一个，重启后仍在 ---------- */
    await page.click('#btn-new-group');
    await page.waitForSelector('#group-name-input');
    await page.fill('#group-name-input', '客户');
    await page.press('#group-name-input', 'Enter');
    await page.waitForTimeout(200);
    await saved((st) => st.groups && st.groups.length === 1 && st.groups[0].name === '客户');
    record('新建的分组落盘成「客户」', readState().groups[0].name === '客户');

    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('#bot-list .bot-item');
    record('重启后新建的分组还在', (await page.locator('.bot-group-head').count()) === 1 &&
      (await page.locator('.bot-group-head').innerText()).includes('客户'));

    console.log('\n' + results.length + '/' + results.length + ' passed');
  } finally {
    if (app) { try { await app.close(); } catch (e) {} }
  }
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
