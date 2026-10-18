#!/usr/bin/env node
/**
 * OpenBot 1.0 浏览器模式烟测（无 Electron）：node test/smoke-web.js
 * 浏览器分支是受限演示：不调用模型、智能体或外部渠道，也不宣称本机文件落盘。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const FILE = 'file://' + path.join(ROOT, 'renderer', 'index.html');
const DOCS = path.join(ROOT, 'docs');

function exePath() {
  const candidates = [];
  try { candidates.push(chromium.executablePath()); } catch (e) {}
  candidates.push(
    path.join(process.env.HOME || '', 'Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  );
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  throw new Error('找不到可用的 Chromium');
}

(async () => {
  fs.mkdirSync(DOCS, { recursive: true });
  const browser = await chromium.launch({ executablePath: exePath(), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  const results = [];
  const check = (name, ok) => results.push((ok ? 'PASS' : 'FAIL') + ' | ' + name);
  const shot = async (name) => page.screenshot({ path: path.join(DOCS, name) });

  await page.goto(FILE, { waitUntil: 'load' });
  await page.waitForTimeout(450);

  /* --- 0. 布局与发布品牌 --- */
  const geo = await page.evaluate(() => {
    const r = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
    return { app: r('#app'), side: r('#sidebar'), main: r('#main'), vw: innerWidth, vh: innerHeight };
  });
  check('整体布局撑满视口', geo.app.w === geo.vw && geo.app.h === geo.vh);
  check('侧栏贴左且通高', geo.side.x === 0 && geo.side.h === geo.vh);
  check('主区域在侧栏右侧', geo.main.x === geo.side.w && geo.main.h === geo.vh);
  check('无横向溢出', await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  check('发布品牌为 OpenBot v0.1.0',
    (await page.locator('.brand').innerText()).includes('OpenBot') &&
    (await page.locator('#app-ver').innerText()) === 'v0.1.0');
  check('renderer CSP 限制远程连接',
    (await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')) ===
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'none'");
  check('没有预置虚构机器人或聊天',
    (await page.locator('.bot-item').count()) === 1 &&
    !(await page.locator('#messages').innerText()).includes('Grok 助手') &&
    !(await page.locator('#messages').innerText()).includes('本地模拟'));

  /* --- 1. 首次使用引导与无假回复边界 --- */
  check('侧栏只提供机器人、新建、接入智能体',
    (await page.locator('#sidebar .bot-item, #sidebar button').count()) === 3);
  check('唯一板块标题是「机器人」', (await page.locator('.side-label').innerText()) === '机器人');
  check('首屏明确引导设置或绑定本机智能体',
    (await page.locator('#messages').innerText()).includes('开始使用 OpenBot') &&
    (await page.locator('#messages').innerText()).includes('不会生成回复'));
  const botBefore = await page.locator('.msg.bot').count();
  await page.fill('#chat-input', '你好，介绍一下你自己');
  await page.press('#chat-input', 'Enter');
  await page.waitForTimeout(250);
  check('未接入时仍记录用户输入', (await page.locator('.msg.user').count()) === 1);
  check('未接入时不生成机器人假回复', (await page.locator('.msg.bot').count()) === botBefore);
  check('未接入提示说明恢复路径', /桌面版|设置|本机智能体/.test(await page.locator('#messages').innerText()));

  /* --- 2. 配置与自定义模型 --- */
  await page.fill('#cfg-persona', '你是一个简洁、可靠的工作助手。');
  await page.fill('#cfg-name', '工作助手');
  await page.selectOption('#cfg-model', 'custom');
  await page.fill('#cfg-model-custom', 'gpt-4.1-mini');
  await page.waitForTimeout(220);
  check('改人设后头部显示已设人设', (await page.locator('#bot-header').innerText()).includes('已设人设'));
  check('改名同步到侧栏', (await page.locator('.bot-item.active .bname').innerText()) === '工作助手');
  check('自定义模型名称可编辑并显示',
    await page.locator('#cfg-model-custom').isVisible() &&
    (await page.locator('#bot-header').innerText()).includes('gpt-4.1-mini'));

  /* --- 3. 渠道边界 --- */
  const configText = await page.locator('#config-panel').innerText();
  check('浏览器模式不提供 Telegram 绑定控件',
    (await page.locator('#ch-telegram').count()) === 0 &&
    configText.includes('浏览器演示') &&
    !configText.includes('Telegram 已连接'));
  check('Discord 清楚标记为暂未支持且无连接控件',
    configText.includes('Discord 暂未支持') &&
    (await page.locator('[data-bind="discord"], #ch-discord').count()) === 0);

  /* --- 4. 模型设置与无障碍模态 --- */
  await page.click('#btn-settings');
  await page.waitForTimeout(180);
  check('设置弹窗带 dialog 语义且可见',
    await page.locator('#set-mask .modal[role="dialog"]').count() === 1 &&
    await page.locator('#set-mask').isVisible());
  const setBox = await page.locator('#set-mask .modal').boundingBox();
  check('设置弹窗在视口内', !!setBox && setBox.y >= 0 && setBox.y + setBox.height <= 861);
  await page.fill('#set-key', 'xai-test-not-real');
  await page.click('#set-save');
  await page.waitForTimeout(220);
  check('浏览器模式保存被明确拒绝',
    (await page.locator('#toast').innerText()).includes('浏览器模式'));
  check('设置弹窗仍在且没有假装成功', await page.locator('#set-mask').isVisible());
  await page.click('#set-close');
  check('关闭设置后焦点回到触发按钮', await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-settings'));

  /* --- 5. 上下文面板 --- */
  await page.click('#btn-ctx');
  await page.waitForTimeout(220);
  check('上下文面板打开', await page.locator('#ctx-mask').isVisible());
  check('上下文弹窗带 dialog 语义', await page.locator('#ctx-mask .modal[role="dialog"]').count() === 1);
  const ctxBox = await page.locator('#ctx-mask .modal.wide').boundingBox();
  check('上下文弹窗没有溢出视口', !!ctxBox && ctxBox.y >= 0 && ctxBox.y + ctxBox.height <= 861);
  check('上下文面板说明技能卡不是工具',
    (await page.locator('#ctx-mask').innerText()).includes('不是可执行工具'));
  await page.click('#ctx-close');
  check('上下文面板可关闭且焦点恢复', await page.locator('#ctx-mask').isHidden() &&
    await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-ctx'));

  /* --- 6. 空间视图与网页屏幕边界 --- */
  await page.click('.view-tab[data-view="space"]');
  await page.waitForTimeout(300);
  check('切到空间视图', await page.locator('#space-view').isVisible());
  check('空间五块卡片（屏幕/文件/技能/记忆/共享）', (await page.locator('.space-card').count()) === 5);
  check('网页屏幕明确为主动操作、没有自主循环',
    (await page.locator('#space-view').innerText()).includes('没有自主循环') &&
    (await page.locator('#space-view').innerText()).includes('浏览器演示'));
  check('浏览器模式屏幕动作全部禁用',
    await page.locator('#scr-open').isDisabled() &&
    await page.locator('#scr-shot').isDisabled() &&
    await page.locator('#scr-look').isDisabled() &&
    await page.locator('#scr-reveal').isDisabled());
  check('浏览器模式导入本机文件禁用', await page.locator('#import-file').isDisabled());

  /* --- 7. 临时空间操作与技能边界 --- */
  await page.fill('#new-file', '测试文件.md');
  await page.click('#add-file');
  await page.waitForTimeout(180);
  check('可在演示页面临时添加私有文件',
    (await page.locator('.space-card').nth(1).innerText()).includes('测试文件.md'));
  await page.click('[data-share-file] >> nth=0');
  await page.waitForTimeout(150);
  check('共享文件仍是显式动作', (await page.locator('.space-card.wide').innerText()).includes('测试文件.md'));
  await page.fill('#new-skill', '自动回复');
  await page.click('#add-skill');
  await page.waitForTimeout(150);
  check('技能卡明确不是可执行工具',
    (await page.locator('.space-card').nth(2).innerText()).includes('不是可执行工具'));
  await page.click('[data-share-skill] >> nth=0');
  await page.waitForTimeout(150);
  check('共享技能仍是显式动作', (await page.locator('.space-card.wide').innerText()).includes('自动回复'));

  /* --- 8. 第二个机器人与独立空间 --- */
  await page.click('#btn-new-bot');
  await page.waitForTimeout(120);
  await page.fill('#m-name', '第二个助手');
  await page.selectOption('#m-model', 'custom');
  await page.fill('#m-model-custom', 'local-gateway-model');
  await page.click('#m-create');
  await page.waitForTimeout(220);
  check('新建后自动选中且持久化自定义模型',
    (await page.locator('.bot-item.active .bname').innerText()) === '第二个助手' &&
    (await page.locator('#bot-header').innerText()).includes('local-gateway-model'));
  check('第二个机器人可见共享空间',
    (await page.locator('.space-card.wide').innerText()).includes('测试文件.md'));
  await page.click('[data-import-file] >> nth=0');
  await page.waitForTimeout(160);
  check('共享文件可引入当前机器人',
    (await page.locator('.space-card').nth(1).innerText()).includes('测试文件.md'));

  /* --- 9. 浏览器演示不落盘 --- */
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(450);
  check('刷新浏览器演示回到空白首屏而非宣称已落盘',
    (await page.locator('.bot-item').count()) === 1 &&
    (await page.locator('.bot-item .bname').innerText()) === '我的 OpenBot' &&
    (await page.locator('#messages').innerText()).includes('开始使用 OpenBot'));

  /* --- 10. 视觉与窄窗口 --- */
  await page.fill('#chat-input', '界面自检');
  await page.click('#btn-send');
  await page.waitForTimeout(180);
  await page.mouse.move(5, 5);
  const look = await page.evaluate(() => {
    const cs = (el) => (el ? getComputedStyle(el) : null);
    const user = document.querySelector('.msg.user');
    const send = document.querySelector('#btn-send');
    const comp = document.querySelector('.composer');
    const sb = send ? send.getBoundingClientRect() : null;
    const px = (v) => (v ? parseFloat(v) : 0);
    return {
      userBg: user ? cs(user).backgroundColor : '',
      userRadius: user ? px(cs(user).borderTopLeftRadius) : 0,
      sendW: sb ? Math.round(sb.width) : 0,
      sendH: sb ? Math.round(sb.height) : 0,
      sendBg: send ? cs(send).backgroundColor : '',
      sendRadius: send ? px(cs(send).borderTopLeftRadius) : 0,
      compRadius: comp ? px(cs(comp).borderTopLeftRadius) : 0
    };
  });
  check('用户消息是圆角气泡', look.userBg === 'rgb(38, 38, 42)' && look.userRadius >= 14);
  const sendRGB = (look.sendBg.match(/\d+/g) || []).map(Number);
  check('发送键是白色圆形', look.sendW === look.sendH && look.sendW >= 30 &&
    sendRGB.length === 3 && sendRGB.every((v) => v >= 220) && look.sendRadius >= 16);
  check('输入区是大圆角', look.compRadius >= 20);

  await page.setViewportSize({ width: 980, height: 640 });
  await page.waitForTimeout(220);
  const narrow = await page.evaluate(() => ({
    overflow: document.body.scrollWidth > innerWidth,
    headerH: document.querySelector('#bot-header').getBoundingClientRect().height
  }));
  check('980x640 无横向溢出', !narrow.overflow);
  check('980x640 头部不溢出', narrow.headerH <= 62);
  await page.setViewportSize({ width: 1440, height: 860 });

  /* --- 11. 删除、派单与截图证据 --- */
  await page.click('#btn-new-bot');
  await page.waitForTimeout(120);
  await page.fill('#m-name', '临时机器人');
  await page.click('#m-create');
  await page.waitForTimeout(180);
  check('新建临时机器人后数量为 2', (await page.locator('.bot-item').count()) === 2);
  await page.click('#btn-del');
  await page.click('#del-yes');
  await page.waitForTimeout(180);
  check('删除临时机器人后回到 1 个', (await page.locator('.bot-item').count()) === 1);
  check('头部有派单入口', await page.locator('#btn-task').count() === 1);
  await page.click('#btn-task');
  await page.waitForTimeout(160);
  check('浏览器模式不打开派单弹窗', await page.locator('#task-mask').isHidden());
  check('浏览器模式明确提示桌面版限制', /桌面版/.test(await page.locator('#toast').innerText()));

  /* --- 12. Codex CLI 执行器模型（桌面 bridge mock，不调用真实 CLI） --- */
  const agentPage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  const agentErrors = [];
  agentPage.on('pageerror', (e) => agentErrors.push(e.message));
  await agentPage.addInitScript(() => {
    const state = {
      version: 4, activeId: 'bot_codex', configOpen: true, view: 'chat',
      bots: [{
        id: 'bot_codex', name: 'Codex 助手', color: '#5b8cff', model: 'grok-4', temperature: 0.7,
        persona: '', channels: { telegram: { connected: false, token: '' } },
        messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null,
        agent: { id: 'codex', name: 'Codex', transport: 'cli', acpSupported: false, model: 'gpt-6.1-sol' }
      }],
      shared: { files: [], skills: [] }
    };
    window.__openbotMockState = state;
    const noop = () => {};
    window.grokbot = {
      isDesktop: true,
      loadState: async () => window.__openbotMockState,
      saveState: async (next) => { window.__openbotMockState = next; return { ok: true }; },
      getConfig: async () => ({ hasKey: false, apiKeyMasked: '', baseUrl: 'https://api.x.ai/v1', source: 'none' }),
      channelStatus: async () => ({}),
      getChannelAccess: async () => ({ ok: true, allowedChatIds: [] }),
      listTasks: async () => ({ ok: true, tasks: [] }),
      onDelta: noop, onDone: noop, onError: noop, onStatus: noop,
      onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop
    };
  });
  await agentPage.goto(FILE, { waitUntil: 'load' });
  await agentPage.waitForTimeout(450);
  check('Codex CLI 显示独立执行器模型输入',
    await agentPage.locator('#cfg-agent-model').count() === 1 &&
    await agentPage.locator('#cfg-agent-model').isVisible() &&
    (await agentPage.locator('#config-panel').innerText()).includes('仅当前机器人、仅 Codex CLI') &&
    (await agentPage.locator('#cfg-agent-model').inputValue()) === 'gpt-6.1-sol');
  await agentPage.screenshot({ path: path.join(DOCS, 'app-codex-cli-v0.1.png') });
  await agentPage.fill('#cfg-agent-model', 'gpt 5.6<script>');
  await agentPage.waitForTimeout(420);
  const safeExecutorModel = await agentPage.locator('#cfg-agent-model').inputValue();
  check('执行器模型限制为 120 字安全字符',
    safeExecutorModel === 'gpt5.6script' && safeExecutorModel.length <= 120);
  await agentPage.fill('#cfg-agent-model', '');
  await agentPage.waitForTimeout(420);
  check('执行器模型留空沿用 CLI 配置',
    (await agentPage.locator('#cfg-agent-model').inputValue()) === '' &&
    await agentPage.evaluate(() => window.__openbotMockState.bots[0].agent.model === ''));
  check('Codex mock bridge 无运行时错误', agentErrors.length === 0);
  await agentPage.close();

  /* --- 12. 云上节点 / 共享仓库 / 配置包：浏览器里如实降级 --- */
  await page.click('#btn-settings');
  await page.waitForTimeout(140);
  const tools = await page.locator('#set-node').count();
  const fleetBtn = await page.locator('#set-fleet-export').count();
  check('设置里有「云上节点」与「导出配置包」入口', tools === 1 && fleetBtn === 1);
  await page.click('#set-node');
  await page.waitForTimeout(220);
  check('浏览器模式仍能打开节点面板', !(await page.locator('#node-mask').isHidden()));
  check('节点面板说明浏览器里不可用', /桌面版/.test(await page.locator('#node-status').innerText()));
  await shot('app-node-v1.png');
  await page.click('#node-close');
  await page.waitForTimeout(120);
  await page.click('#btn-settings');
  await page.waitForTimeout(120);
  await page.click('#set-fleet-export');
  await page.waitForTimeout(180);
  check('浏览器模式导出配置包给出明确提示', /桌面版/.test(await page.locator('#toast').innerText()));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(450);
  await shot('app-chat-v1.png');
  await page.click('#btn-ctx');
  await page.waitForTimeout(180);
  await shot('app-context-v1.png');
  await page.click('#ctx-close');
  await page.click('.view-tab[data-view="space"]');
  await page.waitForTimeout(250);
  await shot('app-space-v1.png');

  check('无 JS 运行时错误', errors.length === 0);
  console.log(results.join('\n'));
  if (errors.length) console.log('ERRORS:\n' + errors.join('\n'));
  const fails = results.filter((r) => r.startsWith('FAIL'));
  console.log('\n' + (results.length - fails.length) + '/' + results.length + ' passed');
  await browser.close();
  process.exit(fails.length || errors.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
