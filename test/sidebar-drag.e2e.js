#!/usr/bin/env node
'use strict';
/**
 * 侧栏拖拽的真 Electron 端到端。
 *
 * 浏览器冒烟用假桥，证明不了「拖完真的写进了 bots.json、重启还在」。这个用例只做这件事，
 * 断言全部落在真实落盘的文件上：
 *
 *   1. 拖机器人进分组：组内数量变、groupId 落盘、松手那次 click 不换当前对话；
 *   2. 拖出分组：落到「拖到这里 = 移出分组」那条上，groupId 变回 null；
 *   3. 主 bot 拖不动：拖到组上什么都不改（它常驻最上面，不参与分组）；
 *   4. 拖组头调顺序：落点线出现、groups 数组顺序互换并落盘，重启后仍是新顺序；
 *   5. 重启后成员关系一个不错位。
 *
 * 不联网、不调用模型、不花 token：
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/sidebar-drag.e2e.js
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

/** 按住源中心 → 越过 5px 抖动阈值 → 移到目标点 → 松手。 */
async function drag(page, fromSel, point, opts) {
  const box = await page.locator(fromSel).first().boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 8, { steps: 4 });
  if (opts && opts.afterStart) await opts.afterStart();
  await page.mouse.move(point.x, point.y, { steps: 10 });
  await page.waitForTimeout(80);
  const mid = opts && opts.mid ? await opts.mid() : null;
  await page.mouse.up();
  await page.waitForTimeout(250);
  return mid;
}

async function centerOf(page, sel) {
  const b = await page.locator(sel).first().boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-drag-'));
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({
    version: 3,
    bots: [
      bot('bot_p', '主 bot', { createdAt: 1 }),
      bot('bot_a', '写作助手', { groupId: 'g1', createdAt: 1 }),
      bot('bot_b', '客服助手', { createdAt: 1000 })
    ],
    groups: [{ id: 'g1', name: '工作', collapsed: false }, { id: 'g2', name: '生活', collapsed: false }],
    activeId: 'bot_p', primaryBotId: 'bot_p', configOpen: false, view: 'chat',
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

    /* ---------- 一、把一个未分组的机器人拖进分组 ---------- */
    const g1 = await centerOf(page, '.bot-group[data-gid="g1"] .bot-group-head');
    const mid = await drag(page, '.bot-item[data-id="bot_b"]', g1, {
      mid: async () => ({
        dragging: await page.locator('#bot-list').getAttribute('class'),
        hint: await page.locator('.bot-group[data-gid="g1"]').getAttribute('class')
      })
    });
    record('拖动中：列表进入 drag-bot 状态，目标组整块高亮（不是拖了没反应）',
      /drag-bot/.test(mid.dragging || '') && /drop-here/.test(mid.hint || ''));
    await saved((st) => st.bots.find((b) => b.id === 'bot_b').groupId === 'g1');
    record('拖进分组：bot_b 的 groupId 落盘成 g1', readState().bots.find((b) => b.id === 'bot_b').groupId === 'g1');
    // 组头悬停时数量会隐藏（让位给「重命名 / 删除」），断言前先把鼠标挪开，
    // 不然量到的是「此刻看不见」而不是「数量是多少」。
    await page.mouse.move(420, 700);
    await page.waitForTimeout(120);
    record('组内数量跟着变（工作 2 个），未分组那段整段消失',
      (await page.locator('.bot-group[data-gid="g1"] .bot-group-head .gcount').innerText()) === '2' &&
      (await page.locator('.bot-ungrouped').count()) === 0);
    record('松手那一下不算点击：当前对话仍是主 bot（没被顺手切走）',
      readState().activeId === 'bot_p');

    /* ---------- 二、拖出分组：落到「移出分组」那条上 ---------- */
    /* ---------- 二、拖到另一个分组，再拖出来 ---------- */
    await drag(page, '.bot-item[data-id="bot_a"]', await centerOf(page, '.bot-group[data-gid="g2"] .bot-group-head'));
    await saved((st) => st.bots.find((b) => b.id === 'bot_a').groupId === 'g2');
    record('拖到另一个分组：bot_a 从 g1 换到 g2', readState().bots.find((b) => b.id === 'bot_a').groupId === 'g2');

    await page.waitForTimeout(80);
    const aBox = await page.locator('.bot-item[data-id="bot_a"]').boundingBox();
    await page.mouse.move(aBox.x + aBox.width / 2, aBox.y + aBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(aBox.x + aBox.width / 2 + 8, aBox.y + aBox.height / 2 + 8, { steps: 4 });
    await page.waitForSelector('.bot-drop-strip');
    const strip = await page.locator('.bot-drop-strip').boundingBox();
    await page.mouse.move(strip.x + strip.width / 2, strip.y + strip.height / 2, { steps: 10 });
    await page.waitForTimeout(80);
    const stripHinted = await page.locator('.bot-drop-strip').getAttribute('class');
    await page.mouse.up();
    await page.waitForTimeout(250);
    record('「移出分组」那条只在拖机器人时出现，并且自己也会高亮', /drop-here/.test(stripHinted || ''));
    await saved((st) => st.bots.find((b) => b.id === 'bot_a').groupId === null);
    record('拖出分组：groupId 变回 null（真的落盘，不是只在界面上消失）',
      readState().bots.find((b) => b.id === 'bot_a').groupId === null);

    /* ---------- 三、主 bot 拖不动 ---------- */
    const beforePrimary = readState().bots.find((b) => b.id === 'bot_p').groupId || null;
    await drag(page, '.bot-item[data-id="bot_p"]', g1);
    record('主 bot 拖不动：仍在第一个，groupId 一个字节都没变',
      (await page.locator('#bot-list .bot-item').first().getAttribute('data-id')) === 'bot_p' &&
      (readState().bots.find((b) => b.id === 'bot_p').groupId || null) === beforePrimary);

    /* ---------- 四、拖组头调顺序 ---------- */
    record('拖之前组顺序是「工作, 生活」',
      readState().groups.map((g) => g.name).join(',') === '工作,生活');
    const g1Top = await page.locator('.bot-group[data-gid="g1"] .bot-group-head').boundingBox();
    const g2Head = await centerOf(page, '.bot-group[data-gid="g2"] .bot-group-head');
    await page.mouse.move(g2Head.x, g2Head.y);
    await page.mouse.down();
    await page.mouse.move(g2Head.x + 6, g2Head.y + 6, { steps: 4 });
    await page.mouse.move(g1Top.x + g1Top.width / 2, g1Top.y + 3, { steps: 10 });
    await page.waitForTimeout(80);
    const gapCount = await page.locator('#bot-list .dnd-gap').count();
    await page.mouse.up();
    await page.waitForTimeout(300);
    record('拖动中出现落点线（插到哪儿看得见）', gapCount === 1);
    await saved((st) => st.groups[0] && st.groups[0].id === 'g2');
    record('拖到「工作」上方：groups 顺序互换并落盘',
      readState().groups.map((g) => g.name).join(',') === '生活,工作');
    record('界面上组头顺序跟着换',
      (await page.locator('.bot-group-head .gname').evaluateAll((els) => els.map((e) => e.textContent).join(','))) === '生活,工作');

    /* ---------- 五、重启后一切照旧 ---------- */
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('#bot-list .bot-item');
    record('重启后组顺序还是「生活, 工作」',
      (await page.locator('.bot-group-head .gname').evaluateAll((els) => els.map((e) => e.textContent).join(','))) === '生活,工作');
    record('重启后成员关系不错位：bot_b 在 g1（工作），bot_a 在未分组',
      (await page.locator('.bot-group[data-gid="g1"] .bot-item').evaluateAll((els) => els.map((e) => e.dataset.id).join(','))) === 'bot_b' &&
      (await page.locator('.bot-ungrouped .bot-item').evaluateAll((els) => els.map((e) => e.dataset.id).join(','))) === 'bot_a');

    console.log('\n' + results.length + '/' + results.length + ' passed');
  } finally {
    if (app) { try { await app.close(); } catch (e) {} }
  }
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
