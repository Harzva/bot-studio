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
// Keep this release's visual evidence beside the task worktree; do not
// overwrite the historical docs screenshots while iterating on the graph.
const DOCS = process.env.OPENBOT_UI_EVIDENCE_DIR || fs.mkdtempSync(path.join(require('os').tmpdir(), 'openbot-web-evidence-'));
// 版本号不写死：从 package.json 读，界面里的静态兜底值必须跟它一致（防漏改）
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function exePath() {
  const candidates = [process.env.OPENBOT_CHROME_PATH];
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

  /* 默认只留聊天：高级设置与低频动作必须由用户主动展开。 */
  check('默认收起高级设置但保留工作屏幕',
    await page.locator('#config-panel').isVisible() &&
    await page.locator('#config-panel .screen-workspace').isVisible() &&
    await page.locator('#ws-screen-control').count() === 1 &&
    await page.locator('#cfg-model').count() === 0 &&
    (await page.locator('#btn-more').getAttribute('aria-expanded')) === 'false');
  await page.locator('#btn-more').focus();
  await page.keyboard.press('Enter');
  check('更多入口支持键盘打开并提供低频动作',
    await page.locator('#more-menu').isVisible() &&
    await page.locator('#more-menu [role="menuitem"]').count() === 3 &&
    (await page.locator('#toggle-config').innerText()) === 'Bot 设置');
  await page.keyboard.press('Escape');
  check('Escape 收起更多并把焦点还给入口',
    await page.locator('#more-menu').isHidden() &&
    await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-more'));
  await page.click('#btn-more');
  await page.click('#toggle-config');
  await page.waitForTimeout(120);
  check('按需打开高级设置后可编辑 Bot 配置',
    await page.locator('#config-panel').isVisible() && await page.locator('#cfg-model').isVisible());
  check('高级设置收起菜单后焦点回到更多入口',
    await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-more'));

  /* --- 0. 布局与发布品牌 --- */
  const geo = await page.evaluate(() => {
    const r = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
    return { app: r('#app'), side: r('#sidebar'), main: r('#main'), vw: innerWidth, vh: innerHeight };
  });
  check('整体布局撑满视口', geo.app.w === geo.vw && geo.app.h === geo.vh);
  check('侧栏贴左且通高', geo.side.x === 0 && geo.side.h === geo.vh);
  check('主区域在侧栏右侧', geo.main.x === geo.side.w && geo.main.h === geo.vh);
  check('无横向溢出', await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  check('发布品牌为 OpenBot v' + VERSION,
    (await page.locator('.brand').innerText()).includes('OpenBot') &&
    (await page.locator('#app-ver').innerText()) === 'v' + VERSION);
  check('renderer CSP 限制远程连接',
    (await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')) ===
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'none'");
  check('没有预置虚构机器人或聊天',
    (await page.locator('.bot-item').count()) === 1 &&
    !(await page.locator('#messages').innerText()).includes('Grok 助手') &&
    !(await page.locator('#messages').innerText()).includes('本地模拟'));
  check('OpenBot 头像模块有稳定默认角色',
    await page.locator('.bot-item .ob-avatar[data-avatar="orbit"]').count() === 1 &&
    await page.locator('#bot-header .ob-avatar[data-avatar="orbit"]').count() === 1 &&
    await page.locator('.bot-item .ob-avatar[aria-hidden="true"]').count() === 1);
  check('头像角色选择器有六个可读按钮',
    await page.locator('#config-panel .avatar-option').count() === 6 &&
    (await page.locator('#config-panel .avatar-option').evaluateAll((els) => els.every((el) =>
      el.tagName === 'BUTTON' && el.getAttribute('aria-label') && el.getAttribute('aria-pressed')
    ))));
  await page.click('#config-panel .avatar-option[data-avatar="wink"]');
  await page.waitForTimeout(120);
  check('切换角色同步左栏与头部',
    await page.locator('.bot-item.active .ob-avatar[data-avatar="wink"]').count() === 1 &&
    await page.locator('#bot-header .ob-avatar[data-avatar="wink"]').count() === 1 &&
    (await page.locator('#config-panel .avatar-option[data-avatar="wink"]').getAttribute('aria-pressed')) === 'true');
  await page.locator('#config-panel .avatar-option[data-avatar="pebble"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
  check('键盘切换角色后焦点留在新按钮',
    await page.evaluate(() => document.activeElement && document.activeElement.matches('.avatar-option[data-avatar="pebble"]')));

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
  check('聊天偏好默认显示进度且隐藏工具细节',
    await page.locator('#set-show-progress').isChecked() &&
    !(await page.locator('#set-show-tool-details').isChecked()));
  await page.locator('#set-show-progress').uncheck();
  await page.locator('#set-show-tool-details').check();
  await page.waitForTimeout(120);
  check('聊天偏好可以切换',
    !(await page.locator('#set-show-progress').isChecked()) &&
    await page.locator('#set-show-tool-details').isChecked());
  await page.locator('#set-show-progress').check();
  await page.locator('#set-show-tool-details').uncheck();
  await page.fill('#set-key', 'xai-test-not-real');
  await page.click('#set-save');
  await page.waitForTimeout(220);
  check('浏览器模式保存被明确拒绝',
    (await page.locator('#toast').innerText()).includes('浏览器模式'));
  check('设置弹窗仍在且没有假装成功', await page.locator('#set-mask').isVisible());
  await page.click('#set-close');
  check('关闭设置后焦点回到触发按钮', await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-settings'));

  /* --- 5. 上下文面板 --- */
  await page.click('#btn-more');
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
    await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-more'));

  /* --- 6. 空间视图与网页屏幕边界 --- */
  await page.click('.view-tab[data-view="space"]');
  await page.waitForTimeout(300);
  check('切到空间视图', await page.locator('#space-view').isVisible());
  check('空间五块卡片（屏幕/文件/技能/记忆/共享）', (await page.locator('.space-card').count()) === 5);
  check('浏览器工作屏幕明确 bot 执行/人工接管边界',
    (await page.locator('#space-view').innerText()).includes('开启工具执行后 bot 可操作') &&
    (await page.locator('#space-view').innerText()).includes('完整 OS 桌面暂不支持') &&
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
  check('新建机器人弹窗也提供六个角色', await page.locator('#m-avatars .avatar-option').count() === 6);
  await page.locator('#m-avatars .avatar-option[data-avatar="nook"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  check('新建弹窗键盘选角后焦点保留',
    await page.evaluate(() => document.activeElement && document.activeElement.matches('#m-avatars .avatar-option[data-avatar="nook"]')));
  await page.fill('#m-name', '第二个助手');
  await page.selectOption('#m-model', 'custom');
  const botsBeforeEmptyModel = await page.locator('.bot-item').count();
  await page.fill('#m-model-custom', '   ');
  await page.click('#m-create');
  check('新建Bot自定义模型为空时留在弹窗且不创建无效模型',
    await page.locator('#modal-mask').isVisible() &&
    await page.locator('.bot-item').count() === botsBeforeEmptyModel &&
    await page.evaluate(() => document.activeElement.id === 'm-model-custom'));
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
  await page.click('#btn-more');
  await page.click('#toggle-config');
  await page.waitForTimeout(120);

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
  check('用户消息是圆角气泡', look.userBg !== 'rgba(0, 0, 0, 0)' && look.userRadius >= 10);
  const sendRGB = (look.sendBg.match(/\d+/g) || []).map(Number);
  check('发送键是圆形动作键', look.sendW === look.sendH && look.sendW >= 30 &&
    sendRGB.length === 3 && look.sendRadius >= 16);
  check('输入区是大圆角', look.compRadius >= 10);

  await page.setViewportSize({ width: 980, height: 640 });
  await page.waitForTimeout(220);
  const narrow = await page.evaluate(() => ({
    overflow: document.body.scrollWidth > innerWidth,
    headerH: document.querySelector('#bot-header').getBoundingClientRect().height
  }));
  check('980x640 无横向溢出', !narrow.overflow);
  check('980x640 头部不溢出', narrow.headerH <= 70);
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
  await page.click('#btn-more');
  check('更多菜单有派单入口', await page.locator('#btn-task').count() === 1 && await page.locator('#btn-task').isVisible());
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
  await agentPage.click('#btn-more');
  await agentPage.click('#toggle-config');
  await agentPage.waitForTimeout(100);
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
  await agentPage.click('#btn-settings');
  await agentPage.waitForTimeout(80);
  check('CLI 路由在接入模型弹窗中保持只读来源说明',
    await agentPage.locator('#set-model').isDisabled() &&
    (await agentPage.locator('#set-model-note').innerText()).includes('CLI'));
  await agentPage.click('#set-close');
  await agentPage.locator('#cfg-tools-enabled').check();
  await agentPage.waitForTimeout(100);
  await agentPage.click('#btn-settings');
  await agentPage.waitForTimeout(80);
  check('agent 绑定且开启 API 工具时仍可编辑 API 模型',
    !(await agentPage.locator('#set-model').isDisabled()) &&
    (await agentPage.locator('#set-model').inputValue()) === 'grok-4' &&
    (await agentPage.locator('#set-model-note').innerText()).includes('当前 Bot'));
  await agentPage.click('#set-close');
  check('Codex mock bridge 无运行时错误', agentErrors.length === 0);
  await agentPage.close();

  /* --- 13. 聊天显示偏好：默认只留对话/当前进度，详情按开关展开 --- */
  const prefsPage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  const prefsErrors = [];
  prefsPage.on('pageerror', (e) => prefsErrors.push(e.message));
  await prefsPage.addInitScript(() => {
    const state = {
      version: 6, activeId: 'bot_pref', primaryBotId: 'bot_pref', configOpen: true, view: 'chat',
      showProgress: true, showToolDetails: false,
      bots: [{
        id: 'bot_pref', name: '偏好验收', color: '#5b8cff', avatar: 'orbit', model: 'grok-4', temperature: 0.7,
        persona: '', toolsEnabled: true, channels: { telegram: { connected: false, token: '' } },
        messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
      }, {
        id: 'bot_other', name: '其他 Bot', color: '#8b5cf6', avatar: 'nook', model: 'grok-4', temperature: 0.7,
        persona: '', toolsEnabled: false, channels: { telegram: { connected: false, token: '' } },
        messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
      }, {
        id: 'bot_cli', name: 'CLI Bot', color: '#0ea5a4', avatar: 'pebble', model: 'grok-4', temperature: 0.7,
        persona: '', toolsEnabled: false, channels: { telegram: { connected: false, token: '' } },
        messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null,
        agent: { id: 'codex', name: 'Codex', transport: 'cli', acpSupported: false, model: 'gpt-6.1-sol' }
      }], shared: { files: [], skills: [] }
    };
    const config = {
      hasKey: true, apiKeyMasked: '••••', baseUrl: 'https://fixture.invalid/v1', source: 'test',
      activeProfileId: '',
      profiles: [
        { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.test/v1', apiKeyMasked: 'sk-…test', hasKey: true, model: 'deepseek-flash' },
        { id: 'aliyun-token-plan', name: '阿里云 Token Plan', baseUrl: 'https://dashscope.test/compatible-mode/v1', apiKeyMasked: 'sk-…aliyun', hasKey: true, model: 'qwen3.7-plus' }
      ]
    };
    const handlers = { delta: [], done: [], error: [], status: [], approval: [], tool: [], state: [] };
    const noop = () => {};
    window.__prefState = state;
    window.__prefConfig = config;
    window.__prefSaved = [];
    window.__prefChat = null;
    window.__prefProfileSelect = [];
    window.__prefProfileUpsert = [];
    window.__prefProfileUpsertFailure = false;
    window.__prefSetConfig = [];
    window.__prefTestConnection = [];
    window.__prefSaveEvents = [];
    window.__prefSaveFailure = false;
    window.grokbot = {
      isDesktop: true,
      loadState: async () => state,
      saveState: async (next) => {
        window.__prefSaveEvents.push('save:start');
        await new Promise((resolve) => setTimeout(resolve, 35));
        if (window.__prefSaveFailure) {
          window.__prefSaveEvents.push('save:fail');
          throw new Error('fixture save failed');
        }
        window.__prefSaved.push(JSON.parse(JSON.stringify(next)));
        Object.assign(state, next);
        window.__prefSaveEvents.push('save:done');
        return { ok: true };
      },
      getConfig: async () => config,
      setConfig: async (patch) => {
        window.__prefSaveEvents.push('set-config');
        window.__prefSetConfig.push({ ...patch });
        if (patch && patch.baseUrl) config.baseUrl = patch.baseUrl;
        if (patch && patch.apiKey) {
          config.hasKey = true;
          config.apiKeyMasked = 'sk-…real';
          config.source = 'input';
        }
        return { ok: true, view: config };
      },
      profileUpsert: async (patch) => {
        window.__prefProfileUpsert.push({ ...patch });
        if (window.__prefProfileUpsertFailure) throw new Error('fixture profile save failed');
        const index = config.profiles.findIndex((p) => p.id === patch.id);
        const previous = index >= 0 ? config.profiles[index] : null;
        const next = {
          id: patch.id,
          name: patch.name || (previous && previous.name) || patch.id,
          baseUrl: patch.baseUrl || (previous && previous.baseUrl) || 'https://fixture.invalid/v1',
          apiKeyMasked: patch.apiKey ? 'sk-…new' : (previous && previous.apiKeyMasked) || '',
          hasKey: !!(patch.apiKey || (previous && previous.hasKey)),
          model: patch.model !== undefined ? patch.model : (previous && previous.model) || ''
        };
        if (index >= 0) config.profiles[index] = next;
        else config.profiles.push(next);
        return { ok: true, view: config, profile: next };
      },
      testConnection: async (args) => {
        window.__prefTestConnection.push(args || {});
        return { ok: true, message: '连接正常', models: ['deepseek-chat'], ms: 5 };
      },
      profileSelect: async (id) => {
        const next = String(id || '');
        window.__prefProfileSelect.push(next);
        config.activeProfileId = next;
        const selected = config.profiles.find((p) => p.id === next);
        config.baseUrl = selected ? selected.baseUrl : 'https://fixture.invalid/v1';
        config.apiKeyMasked = selected ? selected.apiKeyMasked : '••••';
        config.hasKey = selected ? selected.hasKey : true;
        return { ok: true, view: config };
      },
      channelStatus: async () => ({}),
      listTasks: async () => ({ ok: true, tasks: [] }),
      chat: async (args) => { window.__prefSaveEvents.push('chat'); window.__prefChat = args; return { ok: true, streamId: args.streamId }; },
      toolApprove: async () => ({ ok: true }),
      onDelta: (fn) => handlers.delta.push(fn), onDone: (fn) => handlers.done.push(fn), onError: (fn) => handlers.error.push(fn),
      onStatus: (fn) => handlers.status.push(fn), onToolApproval: (fn) => handlers.approval.push(fn), onToolEvent: (fn) => handlers.tool.push(fn),
      onStateChanged: (fn) => handlers.state.push(fn), onTaskUpdate: noop, onChannelStatus: noop, onChannelMessage: noop,
      emitApproval: (req) => handlers.approval.forEach((fn) => fn(req)),
      emitTool: (ev) => handlers.tool.forEach((fn) => fn(ev)),
      emitStatus: (ev) => handlers.status.forEach((fn) => fn(ev)),
      emitDone: (ev) => handlers.done.forEach((fn) => fn(ev)),
      emitState: (next) => handlers.state.forEach((fn) => fn(next))
    };
  });
  await prefsPage.goto(FILE, { waitUntil: 'load' });
  await prefsPage.waitForTimeout(450);
  check('bridge snapshot 保存两项聊天偏好', await prefsPage.evaluate(() => {
    const saved = window.__prefSaved[window.__prefSaved.length - 1];
    return !!saved && saved.showProgress === true && saved.showToolDetails === false;
  }));
  await prefsPage.click('#btn-more');
  await prefsPage.click('#toggle-config');
  await prefsPage.waitForTimeout(100);
  await prefsPage.click('#btn-settings');
  await prefsPage.waitForTimeout(100);
  check('设置列出已保存的 DeepSeek / 阿里云配置',
    await prefsPage.locator('#set-profile option').count() === 4 &&
    (await prefsPage.locator('#set-profile').innerText()).includes('DeepSeek') &&
    (await prefsPage.locator('#set-profile').innerText()).includes('阿里云 Token Plan'));
  check('设置不回填 API Key，只显示掩码',
    (await prefsPage.locator('#set-key').inputValue()) === '' &&
    (await prefsPage.locator('#set-status').innerText()).includes('••••'));
  check('默认 API 设置显示当前 Bot 模型且可编辑',
    (await prefsPage.locator('#set-model').inputValue()) === 'grok-4' &&
    !(await prefsPage.locator('#set-model').isDisabled()) &&
    (await prefsPage.locator('#set-model-note').innerText()).includes('当前 Bot'));
  await prefsPage.fill('#set-model', 'deepseek-chat');
  await prefsPage.fill('#set-key', 'sk-default-real');
  await prefsPage.click('#set-save');
  await prefsPage.waitForFunction(() => document.querySelector('#set-mask').classList.contains('hidden'));
  check('默认模型保存先落盘 Bot 再保存 API 配置且不写入明文 Key', await prefsPage.evaluate(() => {
    const events = window.__prefSaveEvents;
    const saveDone = events.lastIndexOf('save:done');
    const text = JSON.stringify(window.__prefSaved);
    return window.__prefState.bots[0].model === 'deepseek-chat' &&
      window.__prefSaved.at(-1).bots[0].model === 'deepseek-chat' &&
      window.__prefState.bots[1].model === 'grok-4' &&
      window.__prefState.bots[2].agent.model === 'gpt-6.1-sol' &&
      saveDone >= 0 && events.lastIndexOf('set-config') > saveDone &&
      !text.includes('sk-default-real');
  }));
  await prefsPage.fill('#chat-input', '用刚保存的模型发送');
  await prefsPage.click('#btn-send');
  await prefsPage.waitForFunction(() => !!window.__prefChat);
  check('保存后立即发送携带当前 Bot 模型', await prefsPage.evaluate(() => window.__prefChat.model === 'deepseek-chat'));
  await prefsPage.evaluate(() => window.grokbot.emitDone({ botId: 'bot_pref', streamId: window.__prefChat.streamId, text: 'fixture reply', messageId: 'model-save-final' }));
  await prefsPage.waitForTimeout(80);
  await prefsPage.click('#btn-settings');
  await prefsPage.waitForTimeout(80);
  check('重新打开设置读回当前 Bot 模型', (await prefsPage.locator('#set-model').inputValue()) === 'deepseek-chat');
  await prefsPage.click('#set-test');
  await prefsPage.waitForFunction(() => document.querySelector('#set-status').innerText.includes('仍需发送一条对话验证模型'));
  check('测试连接只说明接口可访问且提示仍需对话验证', await prefsPage.evaluate(() =>
    window.__prefTestConnection.length === 1 && window.__prefTestConnection[0].profileId === '') &&
    (await prefsPage.locator('#set-status').innerText()).includes('仍需发送一条对话验证模型'));
  await prefsPage.selectOption('#set-profile', 'deepseek');
  await prefsPage.waitForTimeout(160);
  check('切换 DeepSeek 只绑定当前 Bot，不改变全局默认', await prefsPage.evaluate(() => {
    const bot = window.__prefState.bots[0];
    return window.__prefProfileSelect.length === 0 &&
      window.__prefConfig.activeProfileId === '' &&
      bot.providerId === 'deepseek' && bot.model === 'deepseek-chat';
  }) &&
    (await prefsPage.locator('#set-base').inputValue()) === 'https://api.deepseek.test/v1' &&
    (await prefsPage.locator('#set-key').inputValue()) === '');
  check('命名 profile 模型仍可编辑且不改其他 Bot 或 CLI 模型', await prefsPage.evaluate(() => {
    const bot = window.__prefState.bots[0];
    return !document.querySelector('#set-model').disabled &&
      document.querySelector('#set-model').value === 'deepseek-chat' &&
      bot.model === 'deepseek-chat' &&
      window.__prefState.bots[1].model === 'grok-4' &&
      window.__prefState.bots[2].agent.model === 'gpt-6.1-sol' &&
      window.__prefConfig.profiles.find((p) => p.id === 'deepseek').model === 'deepseek-flash';
  }));
  await prefsPage.fill('#set-model', 'bot-deepseek-model');
  await prefsPage.click('#set-save');
  await prefsPage.waitForFunction(() => document.querySelector('#set-mask').classList.contains('hidden'));
  check('Bot 模型覆盖命名 profile 默认且不改 profile.model', await prefsPage.evaluate(() => {
    const bot = window.__prefState.bots[0];
    return bot.providerId === 'deepseek' && bot.model === 'bot-deepseek-model' &&
      window.__prefConfig.profiles.find((p) => p.id === 'deepseek').model === 'deepseek-flash' &&
      window.__prefConfig.activeProfileId === '';
  }));
  await prefsPage.evaluate(() => { window.__prefState.bots[0].providerId = 'missing-profile'; });
  await prefsPage.click('#btn-settings');
  await prefsPage.waitForTimeout(100);
  check('未知显式 profile 显示未找到且不回退默认', await prefsPage.evaluate(() =>
    document.querySelector('#set-profile').value === 'missing-profile' &&
    document.querySelector('#set-status').innerText.includes('未找到') &&
    document.querySelector('#set-base').value === '' &&
    window.__prefConfig.activeProfileId === ''));
  await prefsPage.selectOption('#set-profile', 'deepseek');
  await prefsPage.waitForTimeout(160);
  await prefsPage.evaluate(() => { window.__prefState.bots[0].model = 'grok-4'; });
  await prefsPage.selectOption('#set-profile', '__new__');
  await prefsPage.fill('#set-profile-name', '新连接验收');
  await prefsPage.fill('#set-base', 'https://new-profile.test/v1');
  await prefsPage.fill('#set-key', 'sk-new-secret');
  await prefsPage.fill('#set-model', 'new-profile-model');
  check('新增模式显示名称字段并保留草稿', await prefsPage.evaluate(() =>
    document.querySelector('#set-profile').value === '__new__' &&
    !document.querySelector('#set-profile-name-row').classList.contains('hidden') &&
    document.querySelector('#set-profile-name').value === '新连接验收'));
  await prefsPage.click('#set-test');
  await prefsPage.waitForFunction(() => document.querySelector('#set-status').innerText.includes('仍需发送一条对话验证模型'));
  const newProfileId = await prefsPage.evaluate(() => window.__prefProfileUpsert.at(-1).id);
  check('新建连接测试创建并绑定当前 Bot，传实际 profileId', await prefsPage.evaluate((id) => {
    const bot = window.__prefState.bots[0];
    return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) &&
      bot.providerId === id && bot.model === 'new-profile-model' &&
      window.__prefTestConnection.at(-1).profileId === id &&
      window.__prefConfig.activeProfileId === '' &&
      !JSON.stringify(window.__prefSaved).includes('sk-new-secret');
  }, newProfileId));
  check('新建连接测试成功后转为当前 Bot 的已绑定连接', await prefsPage.evaluate((id) =>
    !document.querySelector('#set-mask').classList.contains('hidden') &&
    document.querySelector('#set-profile').value === id &&
    document.querySelector('#set-profile-name-row').classList.contains('hidden'), newProfileId));
  await prefsPage.evaluate(() => { window.__prefProfileUpsertFailure = true; });
  await prefsPage.click('#set-save');
  await prefsPage.waitForTimeout(100);
  check('命名连接保存失败保留窗口且重试复用同一 ID', await prefsPage.evaluate((id) =>
    !document.querySelector('#set-mask').classList.contains('hidden') &&
    window.__prefProfileUpsert.at(-1).id === id &&
    document.querySelector('#set-status').innerText.includes('保存失败'), newProfileId));
  await prefsPage.evaluate(() => { window.__prefProfileUpsertFailure = false; });
  await prefsPage.click('#set-save');
  await prefsPage.waitForFunction(() => document.querySelector('#set-mask').classList.contains('hidden'));
  check('命名连接成功后只新增一套并保留 Bot/CLI 隔离', await prefsPage.evaluate((id) => {
    const bot = window.__prefState.bots[0];
    return window.__prefConfig.profiles.filter((p) => p.id === id).length === 1 &&
      bot.providerId === id && bot.model === 'new-profile-model' &&
      window.__prefState.bots[1].model === 'grok-4' &&
      window.__prefState.bots[2].agent.model === 'gpt-6.1-sol' &&
      !JSON.stringify(window.__prefSaved).includes('sk-new-secret');
  }, newProfileId));
  await prefsPage.screenshot({ path: path.join(DOCS, 'app-profiles-settings.png') });
  await prefsPage.click('#btn-settings');
  await prefsPage.waitForTimeout(100);
  await prefsPage.selectOption('#set-profile', '');
  await prefsPage.waitForTimeout(160);
  await prefsPage.fill('#set-model', '');
  const setConfigBeforeEmpty = await prefsPage.evaluate(() => window.__prefSetConfig.length);
  await prefsPage.click('#set-save');
  await prefsPage.waitForTimeout(100);
  check('空模型保存失败时保留设置窗口并可恢复', await prefsPage.evaluate((before) =>
    !document.querySelector('#set-mask').classList.contains('hidden') &&
    document.querySelector('#set-status').innerText.includes('请填写模型名称') &&
    window.__prefSetConfig.length === before, setConfigBeforeEmpty));
  await prefsPage.fill('#set-model', 'default-model-v2');
  await prefsPage.click('#set-save');
  await prefsPage.waitForFunction(() => document.querySelector('#set-mask').classList.contains('hidden'));
  check('模型校验恢复后只更新当前 Bot', await prefsPage.evaluate(() =>
    window.__prefState.bots[0].model === 'default-model-v2' &&
    window.__prefState.bots[1].model === 'grok-4' &&
    window.__prefState.bots[2].agent.model === 'gpt-6.1-sol'));
  await prefsPage.selectOption('#cfg-provider', 'aliyun-token-plan');
  await prefsPage.waitForTimeout(160);
  check('bot 可单独绑定阿里云配置并使用其模型', await prefsPage.evaluate(() => {
    const bot = window.__prefState.bots[0];
    return bot.providerId === 'aliyun-token-plan' && bot.model === 'default-model-v2';
  }) && (await prefsPage.locator('#bot-header').innerText()).includes('default-model-v2'));
  await prefsPage.selectOption('#cfg-model', 'custom');
  await prefsPage.fill('#cfg-model-custom', 'deepseek-v4-pro');
  await prefsPage.waitForTimeout(140);
  check('已绑 profile 的 bot 可保留自选模型', await prefsPage.evaluate(() => {
    const bot = window.__prefState.bots[0];
    return bot.providerId === 'aliyun-token-plan' && bot.model === 'deepseek-v4-pro';
  }) && (await prefsPage.locator('#bot-header').innerText()).includes('deepseek-v4-pro'));
  await prefsPage.selectOption('#cfg-harness', 'legacy');
  await prefsPage.waitForTimeout(350);
  check('bot可独立保存Harness而不改变所选模型和服务', await prefsPage.evaluate(() => {
    const bot = window.__prefSaved.at(-1).bots[0];
    return bot.harness === 'legacy' && bot.providerId === 'aliyun-token-plan' && bot.model === 'deepseek-v4-pro';
  }));
  await prefsPage.evaluate(() => {
    window.__healthChecks = [];
    window.grokbot.runtimeHealth = async () => ({ ok:true, health:{status:'unknown'} });
    window.grokbot.checkRuntimeHealth = async id => {
      window.__healthChecks.push({id, bot:JSON.parse(JSON.stringify(window.__prefSaved.at(-1).bots[0]))});
      return { ok:true, health:{status:'healthy',checkedAt:Date.now(),expiresAt:Date.now()+1800000,reason:''} };
    };
  });
  await prefsPage.selectOption('#cfg-harness', 'pi');
  await prefsPage.locator('#cfg-health-check').click();
  await prefsPage.waitForFunction(() => document.querySelector('#cfg-health-status').textContent.includes('已验证可用'));
  check('健康检测显式点击且先保存最新模型与Harness', await prefsPage.evaluate(() => {
    const checks = window.__healthChecks;
    return checks.length === 1 && checks[0].id === 'bot_pref' && checks[0].bot.harness === 'pi' && checks[0].bot.model === 'deepseek-v4-pro';
  }));
  await prefsPage.evaluate(() => {
    const original = window.grokbot.checkRuntimeHealth;
    window.grokbot.checkRuntimeHealth = async id => {
      const result = await original(id);
      result.health.expiresAt = Date.now() + 150;
      return result;
    };
  });
  await prefsPage.locator('#cfg-health-check').click();
  await prefsPage.waitForFunction(() => document.querySelector('#cfg-health-status').textContent.includes('需重新检测'));
  check('健康结果到期自动失效，过期不会自动发送付费请求', await prefsPage.evaluate(() => window.__healthChecks.length === 2));
  await prefsPage.evaluate(() => { window.__prefSaveFailure = true; });
  await prefsPage.locator('#cfg-health-check').click();
  await prefsPage.waitForFunction(() => document.querySelector('#cfg-health-status').textContent.includes('未检测'));
  check('健康检测保存失败不发探测请求', await prefsPage.evaluate(() => window.__healthChecks.length === 2));
  await prefsPage.evaluate(() => {
    window.__prefSaveFailure = false;
    window.grokbot.checkRuntimeHealth = id => new Promise(resolve => { window.__resolveHealth = resolve; });
  });
  await prefsPage.locator('#cfg-health-check').click();
  await prefsPage.waitForFunction(() => typeof window.__resolveHealth === 'function');
  await prefsPage.selectOption('#cfg-harness', 'legacy');
  await prefsPage.evaluate(() => window.__resolveHealth({ok:true,health:{status:'healthy',checkedAt:Date.now(),expiresAt:Date.now()+1800000}}));
  await prefsPage.waitForTimeout(100);
  check('检测期间切换Harness后，旧健康回执不会覆盖新组合', (await prefsPage.locator('#cfg-health-status').innerText()).includes('未检测'));
  await prefsPage.selectOption('#cfg-harness', 'pi');
  check('profile 元数据保存不包含明文 Key', await prefsPage.evaluate(() => {
    const text = JSON.stringify(window.__prefSaved);
    return !text.includes('sk-deepseek-real') && !text.includes('sk-aliyun-real') && text.includes('aliyun-token-plan');
  }));
  await prefsPage.evaluate(() => { window.__prefChat = null; });
  await prefsPage.fill('#chat-input', '读取测试资料以验证审批展示');
  await prefsPage.click('#btn-send');
  await prefsPage.waitForFunction(() => !!window.__prefChat);
  const approvalRunId = await prefsPage.evaluate(() => window.__prefChat.streamId);
  await prefsPage.evaluate(runId => {
    window.grokbot.emitStatus({ botId:'bot_pref', streamId:runId, status:'正在处理' });
    window.grokbot.emitApproval({ id: 'approval-pref', botId: 'bot_pref', runId, title: '打开验收页面', summary: '需要打开本地 fixture 页面', args: { url: 'http://127.0.0.1:4321/alpha', token: 'secret-token' }, risk: 'confirm' });
    window.grokbot.emitTool({ kind: 'call', botId: 'bot_pref', runId, summary: 'http://127.0.0.1:4321/alpha' });
  }, approvalRunId);
  await prefsPage.waitForTimeout(140);
  await prefsPage.screenshot({ path: path.join(DOCS, 'app-preferences-default.png') });
  const approvalCardText = await prefsPage.locator('.tool-approval[data-approval-id="approval-pref"]').innerText();
  const pendingPresentation = await prefsPage.evaluate(() => ({
    statusText: document.querySelector('#messages .msg.status')?.textContent || '',
    statusMarker: document.querySelector('#messages .msg.status')?.dataset.pendingStatusGeneric || '',
    statusDisplay: document.querySelector('#messages .msg.status') ? getComputedStyle(document.querySelector('#messages .msg.status')).display : '',
    typingDisplay: document.querySelector('#messages .typing') ? getComputedStyle(document.querySelector('#messages .typing')).display : '',
    eventText: document.querySelector('#messages .tool-event')?.textContent || '',
    eventMarker: document.querySelector('#messages .tool-event')?.dataset.pendingStatusGeneric || '',
    eventDisplay: document.querySelector('#messages .tool-event') ? getComputedStyle(document.querySelector('#messages .tool-event')).display : ''
  }));
  check('默认审批卡明确等待本人确认，保留目的、拒绝与停止，隐藏原始参数和枚举风险值',
    await prefsPage.locator('.tool-approval').isVisible() &&
    approvalCardText.includes('打开验收页面') && approvalCardText.includes('需要打开本地 fixture 页面') &&
    approvalCardText.includes('等待你确认') && !approvalCardText.includes('风险：confirm') &&
    await prefsPage.locator('[data-approval-deny="approval-pref"]').isVisible() &&
    await prefsPage.locator('[data-approval-stop="approval-pref"]').isVisible() &&
    await prefsPage.locator('.tool-approval-details').count() === 0 &&
    !(await prefsPage.locator('.tool-event').innerText()).includes('127.0.0.1') &&
    pendingPresentation.statusText === '正在处理' && pendingPresentation.statusMarker === 'true' &&
    pendingPresentation.statusDisplay === 'none' && pendingPresentation.typingDisplay === 'none' &&
    pendingPresentation.eventText === '正在处理' && pendingPresentation.eventMarker === 'true' && pendingPresentation.eventDisplay === 'none');
  await prefsPage.click('#btn-settings');
  await prefsPage.waitForTimeout(100);
  await prefsPage.locator('#set-show-tool-details').check();
  await prefsPage.waitForTimeout(120);
  await prefsPage.click('#set-close');
  await prefsPage.waitForTimeout(120);
  check('打开工具细节后展示已脱敏参数与摘要',
    await prefsPage.locator('.tool-approval-details').count() === 1 &&
    (await prefsPage.locator('.tool-approval-details pre').innerText()).includes('127.0.0.1') &&
    !(await prefsPage.locator('.tool-approval-details pre').innerText()).includes('secret-token') &&
    (await prefsPage.locator('.tool-event').innerText()).includes('127.0.0.1'));
  await prefsPage.screenshot({ path: path.join(DOCS, 'app-preferences-details.png') });
  await prefsPage.click('#btn-settings');
  await prefsPage.waitForTimeout(80);
  await prefsPage.locator('#set-show-tool-details').uncheck();
  await prefsPage.locator('#set-show-progress').uncheck();
  await prefsPage.click('#set-close');
  await prefsPage.waitForTimeout(120);
  await prefsPage.evaluate(() => window.grokbot.emitTool({ kind: 'approval-resolved', id: 'approval-pref', botId: 'bot_pref', ok: true, reason: '已允许' }));
  await prefsPage.waitForFunction(() => !document.querySelector('[data-approval-id="approval-pref"]'));
  await prefsPage.evaluate(runId => {
    const previousPending = pendingFor('bot_pref');
    if (!previousPending || previousPending.id !== runId) throw new Error('fixture stream lost before file approval');
    window.grokbot.emitApproval({ id:'approval-file-pref', botId:'bot_pref', runId, title:'读取 Bot 文件', summary:'Bot “Bot Studio 验收”：读取 Bot 文件 · approval-marker.txt', args:{ path:'approval-marker.txt', token:'secret-token' }, risk:'confirm' });
    window.grokbot.emitTool({ kind:'call', botId:'bot_pref', runId, summary:'approval-marker.txt' });
  }, approvalRunId);
  const fileApproval = prefsPage.locator('.tool-approval[data-approval-id="approval-file-pref"]');
  await fileApproval.waitFor({ state:'visible' });
  await prefsPage.screenshot({ path: path.join(DOCS, 'approval-file-pending.png') });
  const fileApprovalText = await fileApproval.innerText();
  check('文件审批保留标题、文件名与授权范围并等待显式决定',
    fileApprovalText.includes('读取 Bot 文件') && fileApprovalText.includes('approval-marker.txt') &&
    fileApprovalText.includes('Bot Studio 验收') && fileApprovalText.includes('等待你确认') &&
    !fileApprovalText.includes('风险：confirm') &&
    await fileApproval.locator('[data-approval-allow="approval-file-pref"]').isVisible() &&
    await fileApproval.locator('[data-approval-deny="approval-file-pref"]').isVisible() &&
    await fileApproval.locator('[data-approval-stop="approval-file-pref"]').isVisible() &&
    (await prefsPage.locator('#messages .msg.status').evaluate(node => getComputedStyle(node).display)) === 'none' &&
    (await prefsPage.locator('#messages .typing').evaluate(node => getComputedStyle(node).display)) === 'none' &&
    (await prefsPage.locator('#messages .tool-event').evaluate(node => getComputedStyle(node).display)) === 'none');
  await prefsPage.evaluate(() => {
    window.grokbot.emitTool({ kind:'approval-resolved', id:'approval-file-pref', botId:'bot_pref', ok:false, reason:'UI fixture closed without selecting a decision' });
  });
  await prefsPage.waitForFunction(() => !document.querySelector('[data-approval-id="approval-file-pref"]'));
  await prefsPage.evaluate(() => window.grokbot.emitApproval({ id:'approval-danger-pref', botId:'bot_pref', title:'写入共享文件', summary:'将批准的内容写入 runbook.md', args:{ path:'runbook.md' }, risk:'danger' }));
  const dangerApproval = prefsPage.locator('.tool-approval[data-approval-id="approval-danger-pref"]');
  await dangerApproval.waitFor({ state:'visible' });
  check('高风险枚举显示为清晰警示而非原始 danger 值',
    (await dangerApproval.innerText()).includes('风险：高风险操作') && !(await dangerApproval.innerText()).includes('风险：danger'));
  await prefsPage.evaluate(() => window.grokbot.emitTool({ kind:'approval-resolved', id:'approval-danger-pref', botId:'bot_pref', ok:false, reason:'UI fixture closed without selecting a decision' }));
  await prefsPage.waitForFunction(() => !document.querySelector('[data-approval-id="approval-danger-pref"]'));
  await prefsPage.evaluate(runId => window.grokbot.emitDone({ botId:'bot_pref', streamId:runId, text:'fixture finished', messageId:'approval-ui-final' }), approvalRunId);
  await prefsPage.waitForFunction(() => !document.querySelector('#messages .msg.status'));
  await prefsPage.fill('#chat-input', '运行一次工具');
  await prefsPage.click('#btn-send');
  await prefsPage.waitForTimeout(120);
  check('发送前先完成最新快照再调用 bridge.chat', await prefsPage.evaluate(() => {
    const events = window.__prefSaveEvents;
    const saveDone = events.lastIndexOf('save:done');
    const chat = events.lastIndexOf('chat');
    return saveDone >= 0 && chat > saveDone;
  }));
  check('chat 请求携带 bot 显式模型与绑定 profile', await prefsPage.evaluate(() =>
    !!window.__prefChat && window.__prefChat.model === 'deepseek-v4-pro' && window.__prefChat.providerId === 'aliyun-token-plan'
  ));
  await prefsPage.evaluate(() => {
    window.grokbot.emitStatus({ botId: 'bot_pref', streamId: window.__prefChat.streamId, status: '正在调用工具' });
    window.grokbot.emitTool({ kind: 'call', botId: 'bot_pref', summary: '本轮工具调用' });
    window.grokbot.emitDone({ botId: 'bot_pref', streamId: window.__prefChat.streamId, text: 'FIXTURE_TOOL_FINISHED', messageId: 'pref-final', kind: 'tool-run' });
  });
  await prefsPage.waitForTimeout(180);
  check('非流式工具 final 清掉 typing 与在途进度',
    await prefsPage.locator('.typing').count() === 0 &&
    await prefsPage.locator('.msg.status').count() === 0 &&
    await prefsPage.locator('.tool-event').count() === 0 &&
    (await prefsPage.locator('#messages').innerText()).includes('FIXTURE_TOOL_FINISHED'));
  const chatsBeforeSaveFailure = await prefsPage.evaluate(() => window.__prefSaveEvents.filter((x) => x === 'chat').length);
  await prefsPage.evaluate(() => { window.__prefSaveFailure = true; });
  await prefsPage.fill('#chat-input', '保存失败时不应派发');
  await prefsPage.click('#btn-send');
  await prefsPage.waitForTimeout(140);
  check('快照保存失败时不调用 bridge.chat', await prefsPage.evaluate((before) => {
    const events = window.__prefSaveEvents;
    return events.includes('save:fail') && events.filter((x) => x === 'chat').length === before;
  }, chatsBeforeSaveFailure));
  check('偏好 bridge mock 无运行时错误', prefsErrors.length === 0);
  await prefsPage.close();

  /* --- 13. 0.4.1 任务抽屉与虚拟屏幕竞态（延迟 bridge mock） --- */
  const v041Page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  const v041Errors = [];
  v041Page.on('pageerror', (e) => v041Errors.push(e.message));
  await v041Page.addInitScript((version) => {
    const botA = {
      id: 'bot_a', name: '调度 Bot', color: '#5b8cff', avatar: 'orbit', model: 'grok-4', temperature: 0.7,
      persona: '', toolsEnabled: false, channels: { telegram: { connected: false, token: '' } },
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
    };
    const botB = {
      id: 'bot_b', name: '执行 Bot', color: '#8b5cf6', avatar: 'nook', model: 'grok-4', temperature: 0.7,
      persona: '', toolsEnabled: false, channels: { telegram: { connected: false, token: '' } },
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
    };
    const botC = {
      id: 'bot_c', name: '验收 Bot', color: '#e39ab6', avatar: 'wink', model: 'grok-4', temperature: 0.7,
      persona: '', toolsEnabled: false, channels: { telegram: { connected: false, token: '' } },
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
    };
    const botIdle = {
      id: 'bot_idle', name: '闲置 Bot', color: '#84c79a', avatar: 'sprout', model: 'grok-4', temperature: 0.7,
      persona: '', toolsEnabled: false, channels: { telegram: { connected: false, token: '' } },
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
    };
    const state = { version: 6, activeId: 'bot_a', primaryBotId: 'bot_a', configOpen: false, view: 'chat',
      showProgress: true, showToolDetails: false, bots: [botA, botB, botC, botIdle], shared: { files: [], skills: [] } };
    const snapshots = {
      bot_a: [
        { id: 'task_a', botId: 'bot_a', botName: '调度 Bot', agentName: 'Codex', title: '同步结果', status: 'running', statusText: '执行中', preview: '', error: '', dispatchSource: 'bot', delegatorBotId: 'bot_b', delegatorBotName: '执行 Bot' },
        { id: 'task_branch', botId: 'bot_b', botName: '执行 Bot', agentName: 'Codex', title: '分叉任务', status: 'done', statusText: '完成', preview: '分叉结果已收齐', error: '', dispatchSource: 'bot', delegatorBotId: 'bot_a', delegatorBotName: '调度 Bot' }
      ],
      bot_b: [
        { id: 'task_b', botId: 'bot_b', botName: '执行 Bot', agentName: 'Pi Agent', title: '整理清单', status: 'done', statusText: '完成', preview: '已整理两项结果', error: '', dispatchSource: 'user' },
        { id: 'task_c', botId: 'bot_b', botName: '执行 Bot', agentName: 'Pi Agent', title: '中断任务', status: 'interrupted', statusText: '中断', preview: '', error: '应用退出，任务没跑完' },
        { id: 'task_deleted', botId: 'bot_deleted', botName: '已删除 Bot', agentName: 'Pi Agent', title: '保留历史任务', status: 'done', statusText: '完成', preview: '结果仍可查看', error: '', dispatchSource: 'bot', delegatorBotId: 'bot_a', delegatorBotName: '调度 Bot' },
        { id: 'task_source_missing', botId: 'bot_b', botName: '执行 Bot', agentName: 'Pi Agent', title: '来源 Bot 已离线', status: 'done', statusText: '完成', preview: '来源名称仍保留。', error: '', dispatchSource: 'bot', delegatorBotId: 'bot_gone', delegatorBotName: '历史调度 Bot' }
      ],
      bot_c: [{ id: 'task_c_branch', botId: 'bot_c', botName: '验收 Bot', agentName: 'Pi Agent', title: '验收分支', status: 'done', statusText: '完成', preview: '验收通过', error: '', dispatchSource: 'bot', delegatorBotId: 'bot_b', delegatorBotName: '执行 Bot' }],
      bot_idle: []
    };
    const handlers = { task: [], screen: [] };
    const ctl = {
      state, snapshots, handlers, listPending: {}, deferBotA: true, capturePending: null, controlPending: null,
      screenState: {
        bot_a: { botId: 'bot_a', owner: 'agent', running: true, generation: 1, screenId: 'screen-a', url: 'https://a.test', title: 'A', shot: null },
        bot_b: { botId: 'bot_b', owner: 'human', running: true, generation: 1, screenId: 'screen-b', url: 'https://b.test', title: 'B', shot: null }
      }
    };
    ctl.resolveList = (id, tasks) => {
      const resolve = ctl.listPending[id];
      delete ctl.listPending[id];
      if (resolve) resolve({ ok: true, tasks });
    };
    ctl.emitTask = (task, extra = {}) => {
      if (task && task.botId) {
        const current = ctl.snapshots[task.botId] || [];
        const index = current.findIndex((item) => item.id === task.id);
        ctl.snapshots[task.botId] = index >= 0
          ? current.map((item, itemIndex) => itemIndex === index ? { ...item, ...task } : item)
          : [...current, task];
      }
      handlers.task.forEach((fn) => fn({ task, ...extra }));
    };
    ctl.emitScreen = (update) => {
      const screen = update.screen || update;
      if (screen && screen.botId) ctl.screenState[screen.botId] = { ...ctl.screenState[screen.botId], ...screen };
      handlers.screen.forEach((fn) => fn(update));
    };
    ctl.resolveCapture = (result) => {
      const pending = ctl.capturePending;
      ctl.capturePending = null;
      if (pending) pending.resolve(result);
    };
    ctl.rejectControl = (message) => {
      const pending = ctl.controlPending;
      ctl.controlPending = null;
      if (pending) pending.reject(new Error(message || '控制失败'));
    };
    window.__v041 = ctl;
    const listTasks = (id) => {
      if (id === 'bot_a' && ctl.deferBotA) {
        ctl.deferBotA = false;
        return new Promise((resolve) => { ctl.listPending[id] = resolve; });
      }
      if (!id) return Promise.resolve({ ok: true, tasks: Object.values(ctl.snapshots).flat() });
      return Promise.resolve({ ok: true, tasks: ctl.snapshots[id] || [] });
    };
    window.grokbot = {
      isDesktop: true,
      loadState: async () => state,
      saveState: async () => ({ ok: true }),
      getConfig: async () => ({ hasKey: false, apiKeyMasked: '', baseUrl: 'https://fixture.invalid/v1', source: 'test',
        activeProfileId: 'model_fixture', profiles: [{ id: 'model_fixture', name: 'Model fixture', model: 'gateway-default-model', hasKey: false }] }),
      channelStatus: async () => ({}),
      info: async () => ({ version }),
      listTasks,
      screenList: async () => ({ screens: Object.values(ctl.screenState) }),
      screenStatus: async (id) => ({ ok: true, ...ctl.screenState[id] }),
      captureScreen: () => new Promise((resolve, reject) => { ctl.capturePending = { resolve, reject }; }),
      screenControl: (id, action) => new Promise((resolve, reject) => { ctl.controlPending = { id, action, resolve, reject }; }),
      onDelta: () => {}, onDone: () => {}, onError: () => {}, onStatus: () => {},
      onToolApproval: () => {}, onToolEvent: () => {}, onStateChanged: () => {},
      onChannelStatus: () => {}, onChannelMessage: () => {},
      onTaskUpdate: (fn) => handlers.task.push(fn), onScreenUpdate: (fn) => handlers.screen.push(fn)
    };
  }, VERSION);
  await v041Page.goto(FILE, { waitUntil: 'load' });
  await v041Page.waitForFunction(() => !!window.__v041.listPending.bot_a);
  await v041Page.evaluate(() => {
    const finalTask = { id: 'task_a', botId: 'bot_a', botName: '调度 Bot', agentName: 'Codex', title: '同步结果', status: 'done', statusText: '完成', preview: '最终结果摘要', resultPending: true, resultError: '写盘失败，等待重试' };
    const staleSnapshot = window.__v041.snapshots.bot_a.map((task) => ({ ...task }));
    window.__v041.emitTask(finalTask);
    // The first response is the stale payload captured before the event;
    // later list calls read the authoritative snapshot updated by emitTask.
    window.__v041.resolveList('bot_a', staleSnapshot);
  });
  await v041Page.waitForTimeout(120);
  await v041Page.locator('.bot-item[data-id="bot_b"]').click();
  await v041Page.waitForTimeout(160);
  await v041Page.click('#btn-organize');
  await v041Page.click('[data-org-tab="tasks"]');
  await v041Page.waitForTimeout(160);
  const taskDrawerText = await v041Page.locator('#org-body').innerText();
  check('任务抽屉按全组织保留晚到快照前的实时结果',
    taskDrawerText.includes('同步结果') && taskDrawerText.includes('最终结果摘要') &&
    taskDrawerText.includes('结果保存失败') && taskDrawerText.includes('整理清单') && taskDrawerText.includes('中断任务'));
  check('任务抽屉展示中文状态、所属 Bot 与中断说明',
    taskDrawerText.includes('已完成') && taskDrawerText.includes('已中断') &&
    taskDrawerText.includes('所属 Bot：调度 Bot') && taskDrawerText.includes('所属 Bot：执行 Bot') &&
    taskDrawerText.includes('应用退出，任务没跑完'));
  check('任务 tab 默认保留列表并提供关系图切换',
    await v041Page.locator('[data-task-view="list"].on').count() === 1 &&
    await v041Page.locator('[data-task-view="graph"]').count() === 1 &&
    await v041Page.locator('.delegation-graph-root').count() === 0);
  await v041Page.click('[data-task-view="graph"]');
  await v041Page.waitForTimeout(180);
  const graphDrawerText = await v041Page.locator('#org-body').innerText();
  check('关系图用唯一 Bot 节点呈现分叉与多方向关系',
    graphDrawerText.includes('调度 Bot') && graphDrawerText.includes('执行 Bot') &&
    graphDrawerText.includes('验收 Bot') && graphDrawerText.includes('闲置 Bot') &&
    await v041Page.locator('.delegation-graph-node').count() >= 6 &&
    await v041Page.locator('.delegation-bot-node[data-graph-bot="bot_a"] .ob-avatar[data-avatar="orbit"]').count() === 1 &&
    await v041Page.locator('.delegation-bot-node[data-graph-bot="bot_b"] .ob-avatar[data-avatar="nook"]').count() === 1 &&
    await v041Page.locator('.delegation-bot-node[data-graph-bot="bot_idle"].is-idle').count() === 1);
  check('箭头直接连接 Bot 节点并保留 source/target 与 marker-end',
    await v041Page.locator('.delegation-relation-path[data-graph-source="bot:bot_a"][data-graph-target="bot:bot_b"][marker-end]').count() === 1 &&
    await v041Page.locator('.delegation-relation-path[data-graph-source="bot:bot_b"][data-graph-target="bot:bot_a"]').count() === 1 &&
    await v041Page.locator('.delegation-relation-path.is-unknown').count() >= 1 &&
    await v041Page.locator('.delegation-detail-task-node').count() === 0 &&
    await v041Page.locator('.delegation-task-node').count() === 0);
  check('历史 Bot 保留名称并使用中性缺图标',
    (await v041Page.locator('[data-graph-bot="bot_gone"]').innerText()).includes('历史调度 Bot') &&
    await v041Page.locator('[data-graph-bot="bot_gone"] .delegation-neutral-avatar').count() === 1);
  await v041Page.locator('[data-graph-relation][data-graph-source="source:user"][data-graph-target="bot:bot_b"]').dispatchEvent('click');
  check('点选箭头后展开关联任务，任务只在详情区域出现',
    (await v041Page.locator('#delegation-task-detail').innerText()).includes('整理清单') &&
    await v041Page.locator('#delegation-task-detail [data-graph-task="task_b"]').count() === 1 &&
    await v041Page.locator('.delegation-relation-path[data-graph-source="source:user"][data-graph-target="bot:bot_b"]').count() === 1);
  await v041Page.evaluate(() => { document.querySelector('#org-body').scrollTop = 0; });
  await v041Page.screenshot({ path: path.join(DOCS, 'delegation-graph-top-wide.png') });
  await v041Page.setViewportSize({ width: 900, height: 700 });
  await v041Page.waitForTimeout(100);
  await v041Page.screenshot({ path: path.join(DOCS, 'delegation-graph-top-narrow.png') });
  await v041Page.setViewportSize({ width: 1200, height: 760 });
  await v041Page.locator('#delegation-task-detail [data-graph-task="task_b"]').click();
  check('关系图点选任务显示结果摘要并可打开原 Bot 会话',
    (await v041Page.locator('#delegation-task-detail').innerText()).includes('已整理两项结果') &&
    await v041Page.locator('[data-graph-open="bot_b"]').isEnabled());
  await v041Page.locator('[data-graph-node="bot:bot_b"]').click();
  await v041Page.evaluate(() => window.__v041.emitTask({
    id: 'task_b', botId: 'bot_b', botName: '执行 Bot', agentName: 'Pi Agent',
    title: '整理清单', status: 'done', statusText: '完成', preview: 'Bot 选择后仍保持任务列表', error: '', dispatchSource: 'user'
  }));
  await v041Page.waitForTimeout(120);
  check('先选任务再选 Bot，真实任务事件重绘后仍保持 Bot 列表与焦点',
    await v041Page.locator('[data-graph-node="bot:bot_b"].is-selected').count() === 1 &&
    await v041Page.locator('#delegation-task-detail [data-graph-task="task_b"]').count() === 1 &&
    (await v041Page.locator('#delegation-task-detail').innerText()).includes('机器人详情') &&
    await v041Page.evaluate(() => document.activeElement && document.activeElement.dataset.graphNode === 'bot:bot_b'));
  await v041Page.locator('#delegation-task-detail [data-graph-task="task_b"]').click();
  const userToBotBRelation = v041Page.locator('[data-graph-relation][data-graph-source="source:user"][data-graph-target="bot:bot_b"]');
  await userToBotBRelation.focus();
  await userToBotBRelation.dispatchEvent('click');
  await v041Page.evaluate(() => window.__v041.emitTask({
    id: 'task_b', botId: 'bot_b', botName: '执行 Bot', agentName: 'Pi Agent',
    title: '整理清单', status: 'done', statusText: '完成', preview: '箭头选择后仍保持关系列表', error: '', dispatchSource: 'user'
  }));
  await v041Page.waitForTimeout(120);
  check('先选任务再选箭头，真实任务事件重绘后仍保持关系列表与焦点',
    await v041Page.locator('[data-graph-relation][data-graph-source="source:user"][data-graph-target="bot:bot_b"].is-selected').count() === 1 &&
    await v041Page.locator('#delegation-task-detail [data-graph-task="task_b"]').count() === 1 &&
    (await v041Page.locator('#delegation-task-detail').innerText()).includes('关系详情') &&
    await v041Page.evaluate(() => document.activeElement && document.activeElement.dataset.graphRelation));
  await v041Page.locator('#delegation-task-detail [data-graph-task="task_b"]').click();
  const graphScrollBefore = await v041Page.evaluate(() => {
    const body = document.querySelector('#org-body');
    const task = document.querySelector('[data-graph-task="task_b"]');
    const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
    body.scrollTop = Math.min(160, maxScroll);
    task.focus();
    return body.scrollTop;
  });
  await v041Page.evaluate(() => window.__v041.emitTask({
    id: 'task_b', botId: 'bot_b', botName: '执行 Bot', agentName: 'Pi Agent',
    title: '整理清单', status: 'done', statusText: '完成', preview: '已整理两项结果（已确认）', error: '', dispatchSource: 'user'
  }));
  await v041Page.waitForTimeout(120);
  check('任务更新重绘后保持选中、键盘焦点与抽屉滚动位置',
    await v041Page.locator('[data-graph-task="task_b"].is-selected').count() === 1 &&
    await v041Page.evaluate(() => document.activeElement && document.activeElement.dataset.graphTask === 'task_b') &&
    await v041Page.evaluate((before) => {
      const body = document.querySelector('#org-body');
      return body.scrollTop === Math.min(before, Math.max(0, body.scrollHeight - body.clientHeight));
    }, graphScrollBefore));
  await v041Page.locator('[data-graph-relation][data-graph-source="bot:bot_a"][data-graph-target="bot:bot_deleted"]').dispatchEvent('click');
  await v041Page.locator('#delegation-task-detail [data-graph-task="task_deleted"]').click();
  check('已删接收 Bot 的任务保留详情但禁用打开会话',
    (await v041Page.locator('#delegation-task-detail').innerText()).includes('已删除 Bot') &&
    await v041Page.locator('#delegation-task-detail .delegation-open-session').isDisabled());
  await v041Page.setViewportSize({ width: 1200, height: 860 });
  await v041Page.waitForTimeout(100);
  await v041Page.screenshot({ path: path.join(DOCS, 'delegation-graph-wide.png') });
  await v041Page.setViewportSize({ width: 900, height: 700 });
  await v041Page.waitForTimeout(100);
  check('关系图窄宽无横向溢出且仍可读',
    await v041Page.evaluate(() => document.body.scrollWidth <= innerWidth) &&
    await v041Page.locator('.delegation-graph-root').isVisible());
  await v041Page.screenshot({ path: path.join(DOCS, 'delegation-graph-narrow.png') });
  await v041Page.setViewportSize({ width: 1200, height: 760 });
  await v041Page.click('[data-task-view="list"]');
  await v041Page.waitForTimeout(100);
  check('任务可以定位到原 Bot 会话',
    await v041Page.locator('[data-task-open="bot_a"]').count() === 1);
  await v041Page.locator('[data-task-open="bot_a"]').click();
  await v041Page.waitForTimeout(100);
  check('打开会话后抽屉关闭并切回原 Bot',
    await v041Page.locator('#org-drawer').isHidden() &&
    await v041Page.locator('.bot-item.active[data-id="bot_a"]').count() === 1);
  await v041Page.evaluate(() => window.__v041.emitTask({ id: 'task_progress', botId: 'bot_a', botName: '调度 Bot', agentName: 'Codex', title: '进度任务', status: 'running', statusText: '执行中' }));
  await v041Page.waitForTimeout(100);
  check('任务进度默认可见', await v041Page.locator('#task-strip').isVisible());
  await v041Page.click('#btn-settings');
  await v041Page.waitForTimeout(100);
  await v041Page.locator('#set-show-progress').uncheck();
  await v041Page.waitForTimeout(100);
  check('关闭显示进度偏好后隐藏任务进度条', await v041Page.locator('#task-strip').isHidden());
  await v041Page.locator('#set-show-progress').check();
  await v041Page.click('#set-close');

  // The first capture is held while a newer generation closes the screen.
  await v041Page.evaluate(() => setTimeout(() => document.querySelector('.view-tab[data-view="space"]').click(), 0));
  await v041Page.waitForTimeout(120);
  await v041Page.evaluate(() => window.__v041.emitScreen({ botId: 'bot_a', generation: 1, running: true, owner: 'agent', shot: null }));
  await v041Page.evaluate(() => setTimeout(() => document.querySelector('#ws-screen-shot').click(), 0));
  await v041Page.waitForFunction(() => !!window.__v041.capturePending);
  await v041Page.evaluate(() => window.__v041.emitScreen({ botId: 'bot_a', generation: 2, running: false, owner: 'agent', shot: null }));
  await v041Page.evaluate(() => window.__v041.resolveCapture({ ok: true, generation: 1, shot: { dataUrl: 'data:image/png;base64,OLD', width: 10, height: 10 } }));
  await v041Page.waitForTimeout(140);
  const closedScreenText = await v041Page.locator('#config-panel .screen-workspace').innerText();
  check('过时代次截图回包不会复活已关闭屏幕',
    (await v041Page.locator('#config-panel #ws-screen-img').count()) === 0 && /未启动/.test(closedScreenText));

  // A failed control request for A must not repaint the currently selected B workspace.
  await v041Page.evaluate(() => window.__v041.emitScreen({ botId: 'bot_a', generation: 3, running: true, owner: 'agent', shot: null }));
  await v041Page.evaluate(() => window.__v041.resolveCapture({ ok: true, generation: 3, shot: { dataUrl: 'data:image/png;base64,NEW', width: 10, height: 10 } }));
  await v041Page.waitForTimeout(100);
  await v041Page.locator('#ws-screen-control').click();
  await v041Page.locator('[data-screen-select="bot_b"]').click();
  await v041Page.waitForTimeout(100);
  await v041Page.evaluate(() => window.__v041.rejectControl('A 控制失败'));
  await v041Page.waitForTimeout(120);
  check('切换 Bot 后旧屏幕控制失败不覆盖当前屏幕',
    await v041Page.locator('[data-screen-select="bot_b"].selected').count() === 1 &&
    (await v041Page.locator('#ws-screen-control').innerText()) === '交还 bot');
  await v041Page.click('#btn-new-bot');
  check('新建窗口按当前默认连接预填自定义模型',
    await v041Page.locator('#m-model').inputValue() === 'custom' &&
    await v041Page.locator('#m-model-custom').inputValue() === 'gateway-default-model' &&
    await v041Page.locator('#m-model-custom').isVisible());
  await v041Page.fill('#m-name', '显式模型选择');
  await v041Page.screenshot({ path: path.join(DOCS, 'new-bot-model-v060.png') });
  await v041Page.selectOption('#m-model', 'grok-4');
  await v041Page.click('#m-create');
  if (!(await v041Page.locator('#cfg-model').count())) {
    await v041Page.click('#btn-more'); await v041Page.click('#toggle-config');
  }
  check('新建Bot显式选择的模型不被连接默认模型覆盖',
    await v041Page.locator('.bot-item.active .bname').innerText() === '显式模型选择' &&
    await v041Page.locator('#cfg-model').inputValue() === 'grok-4');
  check('0.4.1 延迟 bridge 回归无运行时错误', v041Errors.length === 0);
  await v041Page.close();

  /* --- 14. 云上节点 / 共享仓库 / 配置包：浏览器里如实降级 --- */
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
  await page.click('#btn-more');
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
