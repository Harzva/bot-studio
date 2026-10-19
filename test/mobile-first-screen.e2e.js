'use strict';
/**
 * 手机窄屏首屏（真 Electron，390×844 模拟视口）
 *
 * 验四件事：
 *   1. 首屏不滚动就能看到主 bot，并且点一下真进它的对话；
 *   2. 侧栏在窄屏是抽屉（默认在屏幕外），打开/收起/选中后收起都成立；
 *   3. 主 bot 入口常驻：换到别的 bot，顶栏仍然显示主 bot，点回去就回去；
 *   4. 桌面宽度（1440）一个像素都没变：顶栏不存在、侧栏还是原来那条。
 *
 * 注意：本机 Electron 窗口 minWidth=980，真实拖不到 390 —— 这里用 Playwright 的视口
 * 模拟跑 CSS 断点，测的是布局而不是设备。手机端原生窗口还没做（台账里如实记着）。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { _electron: electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mobile-'));
const evidenceDir = process.env.OPENBOT_MOBILE_EVIDENCE === 'docs'
  ? path.join(root, 'docs')
  : fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mobile-evidence-'));
fs.mkdirSync(evidenceDir, { recursive: true });

const now = Date.now();
function bot(id, name, avatar, color, extra) {
  return Object.assign({
    id, name, avatar, color, model: 'grok-4', temperature: .7, toolsEnabled: false,
    messages: [
      { role: 'user', text: '今天先把门口那块介绍牌改一下。', ts: now - 60000 },
      { role: 'bot', text: '好。我先看现在的文案和目标人群，再给两版改写，你选一版我就动手。', ts: now - 50000 }
    ],
    files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }
  }, extra || {});
}
// 故意把主 bot 放在列表**第二**位：默认进哪段对话不能靠「列表第一个」蒙对。
const second = bot('mobile_second', '芽芽', 'sprout', '#22c55e');
const primary = bot('mobile_primary', '门门', 'peek', '#2878f2');
fs.writeFileSync(path.join(ud, 'bots.json'), JSON.stringify({
  version: 3, bots: [second, primary], activeId: null, primaryBotId: primary.id,
  configOpen: false, shared: { files: [], skills: [] }
}));
// activeId 为空：模拟「上次的对话不在了」，看首屏是不是自己进主 bot。

let app;
const checks = [];
function ok(name) { checks.push(name); }

(async () => {
  const env = { ...process.env, OPENBOT_USERDATA: ud };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  app = await electron.launch({
    executablePath: process.argv[2] ? path.join(process.argv[2], 'Contents/MacOS/OpenBot') : require('electron'),
    args: process.argv[2] ? [] : [root],
    env, timeout: 45000
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.waitForSelector('#chat-input');

  const geo = (sel) => page.locator(sel).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom, display: cs.display, transform: cs.transform };
  });
  const barText = () => page.locator('#mobile-primary').evaluate((el) => ({
    id: el.dataset.botId, primary: el.dataset.primary,
    name: el.querySelector('.mb-name').textContent,
    hint: el.querySelector('.mb-hint').textContent
  }));

  /* ---------- 零、桌面基线（宽度不写死：主题样式表里是 244，别再拿 264 断言） ---------- */
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(150);
  const desktopBaseline = await geo('#sidebar');
  assert.equal(await page.locator('#mobile-bar').isVisible(), false, '桌面宽度下不该有顶栏');

  /* ---------- 一、390×844 首屏 ---------- */
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => matchMedia('(max-width:560px)').matches);
  await page.waitForTimeout(120);

  const bar = await geo('#mobile-bar');
  assert.ok(bar.h > 40, '顶栏没显示出来：' + JSON.stringify(bar));
  assert.equal(await page.locator('#mobile-bar').isVisible(), true);
  const chip = await barText();
  assert.equal(chip.id, primary.id, '顶栏不是主 bot：' + JSON.stringify(chip));
  assert.equal(chip.primary, 'true', '主 bot 没有标 main 标记');
  assert.equal(chip.name, '门门');
  assert.equal(chip.hint, '主机器人');
  ok('390×844 首屏顶栏直接显示主 bot（列表第二位也认得出）');

  // 首屏不滚动：顶栏在视口内，且在聊天区上方
  assert.ok(bar.y >= -0.5 && bar.bottom <= 844, '顶栏不在首屏内：' + JSON.stringify(bar));

  // 侧栏默认在屏幕外（抽屉还没开）。抽屉有 .22s 过渡，等它停稳再量，别量到动画中间。
  await page.waitForFunction(() => document.querySelector('#sidebar').getBoundingClientRect().right <= 1, null, { timeout: 3000 });
  const drawerClosed = await geo('#sidebar');
  assert.ok(drawerClosed.right <= 1, '侧栏没收起，仍然挡着聊天区：' + JSON.stringify(drawerClosed));
  assert.equal(await page.evaluate(() => document.body.classList.contains('mobile-drawer')), false);
  ok('窄屏侧栏默认收成抽屉，聊天区拿回整个宽度');

  // 直接就是主 bot 的对话
  const header = await page.locator('#bot-header').innerText();
  assert.match(header, /门门/, '首屏不是主 bot 的对话：' + header);
  assert.equal(await page.locator('#chat-input').isVisible(), true);
  const msgs = await page.locator('#messages .msg').count();
  assert.ok(msgs >= 2, '主 bot 的历史消息没渲染：' + msgs);
  ok('首屏直接进主 bot 的对话，没有「选一个 bot」的空态');

  assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true, '窄屏出现横向溢出');
  await page.screenshot({ path: path.join(evidenceDir, 'app-mobile-first.png') });
  ok('首屏无横向溢出，截图 docs/app-mobile-first.png');

  /* ---------- 二、顶栏不随滚动消失 ---------- */
  await page.locator('#messages').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(80);
  const barAfterScroll = await geo('#mobile-bar');
  assert.ok(Math.abs(barAfterScroll.y - bar.y) < 0.5, '滚动后顶栏跑了：' + JSON.stringify(barAfterScroll));
  assert.equal(await page.locator('#mobile-primary').isVisible(), true);
  ok('滚到消息底部，主 bot 入口仍然在顶上');

  /* ---------- 三、抽屉：打开 / 选中 / 收起 ---------- */
  await page.click('#mobile-bots-toggle');
  await page.waitForFunction(() => document.body.classList.contains('mobile-drawer'));
  await page.waitForFunction(() => document.querySelector('#sidebar').getBoundingClientRect().x >= -0.5, null, { timeout: 3000 });
  const drawerOpen = await geo('#sidebar');
  assert.ok(drawerOpen.x >= -0.5, '抽屉没滑出来：' + JSON.stringify(drawerOpen));
  assert.equal(await page.locator('#mobile-bots-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#mobile-scrim').isVisible(), true);
  assert.equal(await page.locator('#bot-list .bot-item').count(), 2);
  ok('点一下打开抽屉，遮罩在，两个 bot 都在');

  await page.locator('#bot-list [data-id="mobile_second"]').click();
  await page.waitForFunction(() => !document.body.classList.contains('mobile-drawer'));
  await page.waitForTimeout(260);
  assert.match(await page.locator('#bot-header').innerText(), /芽芽/);
  const stillPrimary = await barText();
  assert.equal(stillPrimary.id, primary.id, '换人后顶栏跟着跑掉了，主 bot 入口没常驻：' + JSON.stringify(stillPrimary));
  assert.equal(stillPrimary.primary, 'true');
  ok('抽屉里选别的 bot：切过去、抽屉收起，顶栏仍然钉在主 bot');

  await page.click('#mobile-primary');
  await page.waitForTimeout(120);
  assert.match(await page.locator('#bot-header').innerText(), /门门/);
  assert.equal(await page.evaluate(() => document.body.classList.contains('mobile-drawer')), false);
  ok('点顶栏的主 bot 入口，直接回到它的对话');

  await page.click('#mobile-bots-toggle');
  await page.waitForFunction(() => document.body.classList.contains('mobile-drawer'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.body.classList.contains('mobile-drawer'));
  ok('Esc 收起抽屉');

  /* ---------- 三点五、配置浮层：窄屏整屏 + 浮动关闭键 ---------- */
  assert.equal(await page.locator('#mobile-config-close').isVisible(), false, '配置没开时不许挂着关闭键');
  await page.click('#toggle-config');
  await page.waitForFunction(() => document.body.classList.contains('mobile-config'));
  const sheet = await geo('#config-panel');
  assert.ok(sheet.w >= 389 && sheet.h >= 843, '配置面板没铺满窄屏：' + JSON.stringify(sheet));
  assert.equal(await page.locator('#mobile-config-close').isVisible(), true);
  await page.click('#mobile-config-close');
  await page.waitForFunction(() => !document.body.classList.contains('mobile-config'));
  assert.equal(await page.locator('#config-panel').isVisible(), false, '关掉后配置面板还留着');
  ok('配置面板在窄屏铺满，浮动关闭键只在该出现时出现');

  /* ---------- 四、桌面宽度回到原样 ---------- */
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => matchMedia('(max-width:560px)').matches), false);
  assert.equal(await page.locator('#mobile-bar').isVisible(), false, '桌面不许顶栏');
  assert.equal(await page.evaluate(() => document.body.classList.contains('mobile-drawer')), false, '回桌面要收抽屉');
  const sidebarDesktop = await geo('#sidebar');
  assert.ok(Math.abs(sidebarDesktop.w - desktopBaseline.w) < 0.5, '桌面侧栏宽度变了：' + JSON.stringify({ before: desktopBaseline.w, after: sidebarDesktop.w }));
  assert.ok(Math.abs(sidebarDesktop.x - desktopBaseline.x) < 0.5, '桌面侧栏位置变了：' + JSON.stringify(sidebarDesktop));
  assert.equal(await page.locator('#mobile-scrim').isVisible(), false);
  ok('1440 宽：顶栏消失、侧栏 264px 归位、遮罩不在');

  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(evidenceDir, 'mobile-first-screen-verification.json'), JSON.stringify({
    ok: true, viewport: '390x844 emulated (Electron window minWidth=980)', checks,
    fixture: '2 bots, primary listed second, activeId null; no model calls'
  }, null, 2));
  console.log('PASS mobile first screen: ' + checks.length + ' checks');
  console.log('evidence: ' + evidenceDir);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
}).finally(async () => {
  if (app) await app.close();
});
