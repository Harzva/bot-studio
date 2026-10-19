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
const DOCS = process.env.OPENBOT_WEB_EVIDENCE || path.join(ROOT, 'docs');
// 版本号不写死：从 package.json 读，界面里的静态兜底值必须跟它一致（防漏改）
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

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
  check('默认收起配置栏，聊天优先', await page.locator('#config-panel').isHidden());
  await page.click('#toggle-config');
  await page.waitForFunction(() => document.body.scrollWidth <= innerWidth);
  await page.locator('#config-panel details').evaluateAll(els=>els.forEach(e=>e.open=true));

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
    await page.locator('.bot-item .ob-avatar[data-avatar="pal-peek"]').count() === 1 &&
    await page.locator('#bot-header .ob-avatar[data-avatar="pal-peek"]').count() === 1 &&
    await page.locator('.bot-item .ob-avatar[aria-hidden="true"]').count() === 1);
  check('头像选择提供三十二个伙伴并保留七个经典角色',
    await page.locator('#config-panel .avatar-option').count() === 39 &&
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
  check('侧栏只提供机器人、分组、新建、接入智能体',
    (await page.locator('#sidebar .bot-item').count()) === 1 &&
    (await page.locator('#sidebar button').count()) === 3);
  check('唯一板块标题是「机器人」（「+ 分组」是它的一个动作，不是第二个板块）',
    (await page.locator('.side-label > span').innerText()) === '机器人');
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
  check('人设保存在配置中，头部不展示内部计数', (await page.locator('#cfg-persona').inputValue()) === '你是一个简洁、可靠的工作助手。' && await page.locator('#bot-header .hd-sub').isHidden());
  check('改名同步到侧栏', (await page.locator('.bot-item.active .bname').innerText()) === '工作助手');
  check('自定义模型名称可编辑并显示',
    await page.locator('#cfg-model-custom').isVisible() &&
    (await page.locator('#cfg-model-custom').inputValue()) === 'gpt-4.1-mini');

  /* --- 3. 渠道边界 --- */
  const configText = await page.locator('#config-panel').innerText();
  check('浏览器模式不提供 Telegram 绑定控件',
    (await page.locator('#ch-telegram').count()) === 0 &&
    configText.includes('浏览器演示') &&
    !configText.includes('Telegram 已连接'));
  check('Discord 清楚标记为暂未支持且无连接控件',
    configText.includes('Discord 暂未支持') &&
    (await page.locator('[data-bind="discord"], #ch-discord').count()) === 0);
  // 群机器人（只发）在浏览器里也必须降级，不能出现「看起来能绑」的输入框
  check('浏览器模式群机器人只给降级说明，没有绑定控件',
    configText.includes('群机器人只能在桌面版绑定') &&
    (await page.locator('#ch-hook-url').count()) === 0 &&
    (await page.locator('#ch-hook-connect').count()) === 0);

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
  await page.click('#set-tab-model');
  await page.fill('#set-key', 'xai-test-not-real');
  await page.click('#set-save');
  await page.waitForTimeout(220);
  check('浏览器模式保存被明确拒绝',
    (await page.locator('#toast').innerText()).includes('浏览器模式'));
  check('设置弹窗仍在且没有假装成功', await page.locator('#set-mask').isVisible());
  await page.click('#set-close');
  check('关闭设置后焦点回到触发按钮', await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-settings'));

  /* --- 5. 上下文面板 --- */
  await page.click('#header-more-toggle');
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
    await page.evaluate(() => document.activeElement && document.activeElement.id === 'header-more-toggle'));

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
  await page.locator('.space-item').filter({has:page.locator('[data-share-file]')}).first().hover();
  await page.click('[data-share-file] >> nth=0');
  await page.waitForTimeout(150);
  check('共享文件仍是显式动作', (await page.locator('.space-card.wide').innerText()).includes('测试文件.md'));
  await page.fill('#new-skill', '自动回复');
  await page.click('#add-skill');
  await page.waitForTimeout(150);
  check('技能卡明确不是可执行工具',
    (await page.locator('.space-card').nth(2).innerText()).includes('不是可执行工具'));
  await page.locator('.space-item').filter({has:page.locator('[data-share-skill]')}).first().hover();
  await page.click('[data-share-skill] >> nth=0');
  await page.waitForTimeout(150);
  check('共享技能仍是显式动作', (await page.locator('.space-card.wide').innerText()).includes('自动回复'));

  /* --- 8. 第二个机器人与独立空间 --- */
  await page.click('#btn-new-bot');
  await page.waitForTimeout(120);
  check('新建弹窗提供三十二个伙伴和经典角色', await page.locator('#m-avatars .avatar-option').count() === 39);
  await page.click('#m-appearance>summary');
  await page.click('#m-avatars .avatar-legacy>summary');
  await page.locator('#m-avatars .avatar-option[data-avatar="nook"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  check('新建弹窗键盘选角后焦点保留',
    await page.evaluate(() => document.activeElement && document.activeElement.matches('#m-avatars .avatar-option[data-avatar="nook"]')));
  await page.fill('#m-name', '第二个助手');
  await page.selectOption('#m-model', 'custom');
  await page.fill('#m-model-custom', 'local-gateway-model');
  await page.click('#m-create');
  await page.waitForTimeout(220);
  check('新建后自动选中且持久化自定义模型',
    (await page.locator('.bot-item.active .bname').innerText()) === '第二个助手' &&
    (await page.locator('.bot-item.active .bsub').innerText()).includes('local-gateway-model'));
  check('第二个机器人可见共享空间',
    (await page.locator('.space-card.wide').innerText()).includes('测试文件.md'));
  await page.locator('.space-item').filter({has:page.locator('[data-import-file]')}).first().hover();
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
  if(await page.locator('#config-panel').isHidden())await page.click('#toggle-config');
  if(!await page.locator('#inspector-danger').evaluate(e=>e.open))await page.click('#inspector-danger-toggle');
  await page.click('#btn-del');
  await page.click('#del-yes');
  await page.waitForTimeout(180);
  check('删除临时机器人后回到 1 个', (await page.locator('.bot-item').count()) === 1);
  check('头部有派单入口', await page.locator('#btn-task').count() === 1);
  await page.click('#header-more-toggle');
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
      onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop, onTaskPush: noop
    };
  });
  await agentPage.goto(FILE, { waitUntil: 'load' });
  await agentPage.waitForTimeout(450);
  await agentPage.click('#toggle-config');
  await agentPage.locator('#config-panel details').evaluateAll(els=>els.forEach(e=>e.open=true));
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
        window.__prefSaved.push(next);
        Object.assign(state, next);
        window.__prefSaveEvents.push('save:done');
        return { ok: true };
      },
      getConfig: async () => config,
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
  await prefsPage.click('#toggle-config');
  await prefsPage.locator('#config-panel details').evaluateAll(els=>els.forEach(e=>e.open=true));
  check('bridge snapshot 保存两项聊天偏好', await prefsPage.evaluate(() => {
    const saved = window.__prefSaved[window.__prefSaved.length - 1];
    return !!saved && saved.showProgress === true && saved.showToolDetails === false;
  }));
  await prefsPage.click('#btn-settings');
  await prefsPage.click('#set-tab-model');
  await prefsPage.waitForTimeout(100);
  check('设置列出已保存的 DeepSeek / 阿里云配置',
    await prefsPage.locator('#set-profile option').count() === 3 &&
    (await prefsPage.locator('#set-profile').innerText()).includes('DeepSeek') &&
    (await prefsPage.locator('#set-profile').innerText()).includes('阿里云 Token Plan'));
  check('设置不回填 API Key，只显示掩码',
    (await prefsPage.locator('#set-key').inputValue()) === '' &&
    (await prefsPage.locator('#set-status').innerText()).includes('••••'));
  await prefsPage.selectOption('#set-profile', 'deepseek');
  await prefsPage.waitForTimeout(160);
  check('切换 DeepSeek 配置调用 bridge 并更新模型信息', await prefsPage.evaluate(() => {
    const bot = window.__prefState.bots[0];
    return window.__prefProfileSelect[window.__prefProfileSelect.length - 1] === 'deepseek' &&
      window.__prefConfig.activeProfileId === 'deepseek' &&
      bot.model === 'deepseek-flash';
  }) &&
    (await prefsPage.locator('#set-base').inputValue()) === 'https://api.deepseek.test/v1' &&
    (await prefsPage.locator('#set-key').inputValue()) === '');
  await prefsPage.screenshot({ path: path.join(DOCS, 'app-profiles-settings.png') });
  await prefsPage.click('#set-close');
  await prefsPage.waitForTimeout(100);
  await prefsPage.selectOption('#cfg-provider', 'aliyun-token-plan');
  await prefsPage.waitForTimeout(160);
  check('bot 可单独绑定阿里云配置并使用其模型', await prefsPage.evaluate(() => {
    const bot = window.__prefState.bots[0];
    return bot.providerId === 'aliyun-token-plan' && bot.model === 'qwen3.7-plus';
  }) && (await prefsPage.locator('#bot-header').innerText()).includes('qwen3.7-plus'));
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
  if (!await prefsPage.locator('#cfg-health-details').evaluate(el => el.open)) {
    await prefsPage.locator('#cfg-health-details>summary').press('Enter');
  }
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
  await prefsPage.evaluate(() => {
    window.grokbot.emitApproval({ id: 'approval-pref', botId: 'bot_pref', title: '打开验收页面', summary: '需要打开本地 fixture 页面', args: { url: 'http://127.0.0.1:4321/alpha', token: 'secret-token' }, risk: 'confirm' });
    window.grokbot.emitTool({ kind: 'call', botId: 'bot_pref', summary: 'http://127.0.0.1:4321/alpha' });
  });
  await prefsPage.waitForTimeout(140);
  await prefsPage.screenshot({ path: path.join(DOCS, 'app-preferences-default.png') });
  check('默认聊天保留审批目的/风险但隐藏参数与调用摘要',
    await prefsPage.locator('.tool-approval').isVisible() &&
    (await prefsPage.locator('.tool-approval').innerText()).includes('打开验收页面') &&
    (await prefsPage.locator('.tool-approval').innerText()).includes('风险：confirm') &&
    await prefsPage.locator('.tool-approval-details').count() === 0 &&
    !(await prefsPage.locator('.tool-event').innerText()).includes('127.0.0.1'));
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

  /* --- 14. 云上节点 / 共享仓库 / 配置包：浏览器里如实降级 --- */
  await page.click('#btn-settings');
  await page.waitForTimeout(140);
  const tools = await page.locator('#set-node').count();
  const fleetBtn = await page.locator('#set-fleet-export').count();
  check('设置里有「云上节点」与「导出配置包」入口', tools === 1 && fleetBtn === 1);
  await page.click('#set-tab-data');
  await page.click('#set-node');
  await page.waitForTimeout(220);
  check('浏览器模式仍能打开节点面板', !(await page.locator('#node-mask').isHidden()));
  check('节点面板说明浏览器里不可用', /桌面版/.test(await page.locator('#node-status').innerText()));
  await shot('app-node-v1.png');
  await page.click('#node-close');
  await page.waitForTimeout(120);
  await page.click('#btn-settings');
  await page.waitForTimeout(120);
  await page.click('#set-tab-data');
  await page.click('#set-fleet-export');
  await page.waitForTimeout(180);
  check('浏览器模式导出配置包给出明确提示', /桌面版/.test(await page.locator('#toast').innerText()));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  /* --- 15. 群机器人渠道（只能发）：桌面 bridge mock，不联系真实群 --- */
  const hookPage = await browser.newPage({ viewport: { width: 1200, height: 820 } });
  const hookErrors = [];
  hookPage.on('pageerror', (e) => hookErrors.push(e.message));
  await hookPage.addInitScript(() => {
    const state = {
      version: 6, activeId: 'bot_hook', configOpen: true, view: 'chat',
      bots: [{
        id: 'bot_hook', name: '推送助手', color: '#5b8cff', avatar: 'orbit', model: 'grok-4', temperature: 0.7,
        persona: '', channels: {},
        messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
      }],
      shared: { files: [], skills: [] }
    };
    window.__openbotMockState = state;
    window.__hookCalls = { bind: [], send: [], unbind: [], push: [] };
    window.__hookPush = true;
    const noop = () => {};
    const hookStatus = () => {
      const b = window.__openbotMockState.bots[0];
      const w = (b.channels || {}).webhook;
      if (!w || !w.connected) return { [b.id]: { botId: b.id, running: false, chats: 0, messages: 0, lastActive: 0, lastError: '', webhook: null } };
      return { [b.id]: { botId: b.id, running: false, chats: 0, messages: 0, lastActive: 0, lastError: '',
        webhook: { platform: w.platform, label: '飞书群机器人', name: w.name || '飞书群机器人', inbound: false,
          target: 'https://open.feishu.cn/open-apis/bot/v2/hook', missing: false, addedAt: Date.now(), lastSentAt: 0, lastError: '',
          pushTasks: window.__hookPush, pushCount: 0, lastPushAt: 0, lastPushError: '' } } };
    };
    window.grokbot = {
      isDesktop: true,
      loadState: async () => window.__openbotMockState,
      saveState: async (next) => { window.__openbotMockState = next; return { ok: true }; },
      getConfig: async () => ({ hasKey: false, apiKeyMasked: '', baseUrl: 'https://api.x.ai/v1', source: 'none' }),
      channelStatus: async () => hookStatus(),
      getChannelAccess: async () => ({ ok: true, allowedChatIds: [] }),
      bindWebhook: async (botId, payload) => {
        window.__hookCalls.bind.push({ botId, platform: payload && payload.platform, url: payload && payload.url });
        return { ok: true, platform: payload && payload.platform, label: '飞书群机器人', name: '飞书群机器人',
          inbound: false, target: 'https://open.feishu.cn/open-apis/bot/v2/hook', missing: false,
          addedAt: Date.now(), lastSentAt: 0, lastError: '' };
      },
      sendWebhook: async (botId, text) => { window.__hookCalls.send.push({ botId, text }); return { ok: true, parts: 1 }; },
      setWebhookPush: async (botId, enabled) => {
        window.__hookCalls.push.push({ botId, enabled });
        window.__hookPush = enabled !== false;
        return { ok: true, pushTasks: window.__hookPush };
      },
      unbindWebhook: async (botId) => { window.__hookCalls.unbind.push(botId); return { ok: true }; },
      listTasks: async () => ({ ok: true, tasks: [] }),
      onDelta: noop, onDone: noop, onError: noop, onStatus: noop,
      onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop, onTaskPush: noop
    };
  });
  await hookPage.goto(FILE, { waitUntil: 'load' });
  await hookPage.waitForTimeout(450);
  await hookPage.click('#toggle-config');
  await hookPage.locator('#config-panel details').evaluateAll(els=>els.forEach(e=>e.open=true));
  check('桌面模式下群机器人给出平台选择与地址输入',
    await hookPage.locator('#ch-hook-platform').count() === 1 &&
    await hookPage.locator('#ch-hook-url').count() === 1 &&
    /\u53ea\u80fd\u53d1/.test(await hookPage.locator('#config-panel').innerText()));
  await hookPage.selectOption('#ch-hook-platform', 'feishu');
  await hookPage.fill('#ch-hook-url', 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture-key');
  await hookPage.click('#ch-hook-connect');
  await hookPage.waitForTimeout(320);
  const hookBind = await hookPage.evaluate(() => window.__hookCalls.bind);
  check('绑定把平台与地址原样交给主进程（地址不写进 bots.json）',
    hookBind.length === 1 && hookBind[0].platform === 'feishu' &&
    hookBind[0].url === 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture-key' &&
    await hookPage.evaluate(() => {
      const b = window.__openbotMockState.bots[0];
      const raw = JSON.stringify(b);
      return raw.indexOf('fixture-key') < 0 && !!(b.channels && b.channels.webhook && b.channels.webhook.connected);
    }));
  const hookPanel = await hookPage.locator('#config-panel').innerText();
  check('绑定后显示「已绑定 · 只能发」与脱敏地址',
    /已绑定 \u00b7 只能发/.test(hookPanel) &&
    hookPanel.includes('https://open.feishu.cn/open-apis/bot/v2/hook') &&
    !hookPanel.includes('fixture-key'));
  check('侧栏把这个 bot 算作 1 个渠道',
    /1 \u4e2a\u6e20\u9053/.test(await hookPage.locator('.bot-item.active').innerText()));
  // 派单推送开关：绑群之后界面上要能看见它现在开着，并且关掉是一次真实 IPC
  const hookPanelBound = await hookPage.locator('#config-panel').innerText();
  check('绑定后可见「派单结束推送到群」，默认是开',
    /\u6d3e\u5355\u7ed3\u675f\u63a8\u9001\u5230\u7fa4/.test(hookPanelBound) &&
    /\u5f00/.test(await hookPage.locator('#ch-hook-push-state').innerText()) &&
    await hookPage.locator('#ch-hook-push').count() === 1);
  await hookPage.click('#ch-hook-push');
  await hookPage.waitForTimeout(320);
  const pushToggle = await hookPage.evaluate(() => ({ calls: window.__hookCalls.push, flag: window.__hookPush }));
  check('关掉派单推送走主进程一次，并且界面如实变成「关」',
    pushToggle.calls.length === 1 && pushToggle.calls[0].botId === 'bot_hook' && pushToggle.calls[0].enabled === false &&
    pushToggle.flag === false &&
    /\u5173/.test(await hookPage.locator('#ch-hook-push-state').innerText()) &&
    /\u5df2\u5173\u95ed/.test(await hookPage.locator('#ch-hook-push-note').innerText()));
  await hookPage.screenshot({ path: path.join(DOCS, 'app-webhook-v1.png') });
  await hookPage.click('#ch-hook-test');
  await hookPage.waitForTimeout(320);
  const hookSend = await hookPage.evaluate(() => window.__hookCalls.send);
  check('发测试消息走主进程，并提示已经发到群里',
    hookSend.length === 1 && hookSend[0].botId === 'bot_hook' && hookSend[0].text.length > 0 &&
    /\u5df2\u53d1\u5230\u7fa4\u91cc/.test(await hookPage.locator('#toast').innerText()));
  await hookPage.click('#ch-hook-disconnect');
  await hookPage.waitForTimeout(320);
  const hookAfter = await hookPage.evaluate(() => ({
    calls: window.__hookCalls.unbind,
    channels: window.__openbotMockState.bots[0].channels
  }));
  check('解绑后回到未绑定态，并把渠道从 bot 上摘掉',
    hookAfter.calls.length === 1 && !hookAfter.channels.webhook &&
    await hookPage.locator('#ch-hook-url').count() === 1);
  check('群机器人 bridge mock 无运行时错误', hookErrors.length === 0);
  await hookPage.close();

  /* --- 15b. 派单推送的 Telegram 出口：目标会话 + 群优先口径 + 积压重投 --- */
  const tgPushPage = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const tgPushErrors = [];
  tgPushPage.on('pageerror', (e) => tgPushErrors.push(e.message));
  await tgPushPage.addInitScript(() => {
    const state = {
      version: 6, activeId: 'bot_tg', configOpen: true, view: 'chat',
      bots: [{
        id: 'bot_tg', name: '手机助手', color: '#5b8cff', avatar: 'orbit', model: 'grok-4', temperature: 0.7,
        persona: '', channels: { telegram: { connected: true, username: 'openbot_bot' }, webhook: { connected: true, platform: 'wecom', name: '值班群' } },
        messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null
      }],
      shared: { files: [], skills: [] }
    };
    window.__openbotMockState = state;
    window.__tgPushOn = false;
    window.__tgPushTarget = '';
    window.__tgPushCalls = [];
    window.__tgRetryCalls = 0;
    const noop = () => {};
    const status = () => {
      const on = window.__tgPushOn;
      return {
        bot_tg: {
          botId: 'bot_tg', running: true, username: 'openbot_bot', chats: 2, messages: 5, lastActive: Date.now(), lastError: '',
          webhook: { platform: 'wecom', label: '企业微信群机器人', name: '值班群', inbound: false,
            target: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send', missing: false, addedAt: Date.now(),
            lastSentAt: 0, lastError: '', pushTasks: true, pushCount: 0, lastPushAt: 0, lastPushError: '' },
          push: {
            channel: on ? 'webhook' : '',
            target: '', label: '值班群', text: on ? '群机器人「值班群」' : '通知出口都关着',
            reason: on ? '' : 'off', blocked: '', candidates: on ? ['webhook', 'telegram'] : [],
            pending: on ? 1 : 0, lastError: '', lastAt: 0,
            webhook: { enabled: true, count: 0, lastError: '' },
            telegram: { enabled: on, count: 0, lastError: '' }
          },
          telegramPush: {
            bound: true, pushTasks: on, enabled: on, chatId: '123456789', chosen: window.__tgPushTarget, auto: !window.__tgPushTarget,
            chats: [
              { chatId: '123456789', title: '老王', updatedAt: Date.now() },
              { chatId: '-100999', title: '值班群', updatedAt: Date.now() - 60000 }
            ],
            available: true
          }
        }
      };
    };
    window.grokbot = {
      isDesktop: true,
      loadState: async () => window.__openbotMockState,
      saveState: async (next) => { window.__openbotMockState = next; return { ok: true }; },
      getConfig: async () => ({ hasKey: false, apiKeyMasked: '', baseUrl: 'https://api.x.ai/v1', source: 'none' }),
      channelStatus: async () => status(),
      getChannelAccess: async () => ({ ok: true, allowedChatIds: ['123456789'] }),
      setTelegramPush: async (botId, req) => {
        window.__tgPushCalls.push({ botId, req: req || null });
        if (req && req.enabled !== undefined) window.__tgPushOn = req.enabled !== false;
        if (req && req.chatId !== undefined) window.__tgPushTarget = req.chatId;
        return { ok: true, pushTasks: window.__tgPushOn, chatId: window.__tgPushTarget, route: {} };
      },
      retryPush: async () => { window.__tgRetryCalls += 1; return { ok: true, tried: 1, sent: 1, dead: 0 }; },
      listTasks: async () => ({ ok: true, tasks: [] }),
      onDelta: noop, onDone: noop, onError: noop, onStatus: noop,
      onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop, onTaskPush: noop
    };
  });
  await tgPushPage.goto(FILE, { waitUntil: 'load' });
  await tgPushPage.waitForTimeout(450);
  await tgPushPage.click('#toggle-config');
  await tgPushPage.locator('#config-panel details').evaluateAll(els=>els.forEach(e=>e.open=true));
  check('Telegram 渠道卡里有「派单结束推到 Telegram」，默认关并说明不推手机',
    await tgPushPage.locator('#ch-tg-push').count() === 1 &&
    /\u6d3e\u5355\u7ed3\u675f\u63a8\u5230 Telegram/.test(await tgPushPage.locator('#config-panel').innerText()) &&
    /\u5173/.test(await tgPushPage.locator('#ch-tg-push-state').innerText()) &&
    /\u53ea\u5728 App \u91cc\u7559\u4e00\u6761/.test(await tgPushPage.locator('#ch-tg-push-note').innerText()));
  await tgPushPage.click('#ch-tg-push');
  await tgPushPage.waitForTimeout(320);
  const tgPushOn = await tgPushPage.evaluate(() => window.__tgPushCalls[0]);
  check('打开开关把「跟随最近活跃会话」交给主进程（不猜一个没说过话的 id）',
    tgPushOn && tgPushOn.botId === 'bot_tg' && tgPushOn.req.enabled === true && tgPushOn.req.chatId === '');
  const tgPushNoteOn = await tgPushPage.locator('#ch-tg-push-note').innerText();
  check('群机器人也开着时，当场说清「群优先、不会改投」',
    /\u7fa4\u673a\u5668\u4eba\u73b0\u5728\u4f18\u5148/.test(tgPushNoteOn) && /\u4e0d\u4f1a\u6539\u6295/.test(tgPushNoteOn));
  await tgPushPage.selectOption('#ch-tg-push-target', '-100999');
  await tgPushPage.waitForTimeout(320);
  const tgTargetCall = await tgPushPage.evaluate(() => window.__tgPushCalls[window.__tgPushCalls.length - 1]);
  check('换目标会话是一次真实 IPC，只传 chatId 不动开关',
    tgTargetCall && tgTargetCall.req.chatId === '-100999' && tgTargetCall.req.enabled === undefined);
  check('有积压时显示「正在重投」，并能立刻重试一次',
    /\u6b63\u5728\u91cd\u6295/.test(await tgPushPage.locator('#ch-tg-push-pending').innerText()));
  await tgPushPage.click('#ch-tg-push-retry');
  await tgPushPage.waitForTimeout(320);
  check('点「立刻重试」走主进程一次',
    await tgPushPage.evaluate(() => window.__tgRetryCalls === 1));
  check('Telegram 推送出口 mock 无运行时错误', tgPushErrors.length === 0);
  await tgPushPage.close();

  /* --- 贾维斯形态：一个开关，只剩主 bot 的对话 --- */
  // 这一段要证明的不是「侧栏被藏了」，而是「写进去的对话是另一段」：
  // 在贾维斯里说的话不能落进主对话，退出后主对话原样还在，重进又接得上。
  const jvPage = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  const jvErrors = [];
  jvPage.on('pageerror', (e) => jvErrors.push('pageerror: ' + e.message));
  jvPage.on('console', (m) => { if (m.type() === 'error') jvErrors.push('console: ' + m.text()); });
  await jvPage.addInitScript(() => {
    const noop = () => {};
    window.__saved = {
      version: 7,
      bots: [{
        id: 'bot_jv', name: '主 bot', color: '#5b8cff', avatar: 'pal-peek', model: 'grok-4', temperature: 0.7,
        persona: '做事的人', toolsEnabled: false,
        channels: { telegram: { connected: false, token: '' } },
        messages: [{ role: 'user', text: '主对话里的旧话', ts: Date.now() - 5000 }],
        files: [], skills: [], memory: { profile: '', journal: [] }, summary: null, createdAt: 1
      }],
      activeId: 'bot_jv', primaryBotId: 'bot_jv', shared: { files: [], skills: [] }
    };
    // 刷新后要能读到「上一次落盘的快照」，否则测不出形态是否被记住。
    try {
      const prev = sessionStorage.getItem('__openbot_jv_state');
      if (prev) window.__saved = JSON.parse(prev);
    } catch (e) {}
    window.__chatCalls = [];
    window.grokbot = {
      isDesktop: true,
      loadState: async () => window.__saved,
      saveState: async (next) => {
        window.__saved = next;
        try { sessionStorage.setItem('__openbot_jv_state', JSON.stringify(next)); } catch (e) {}
        return { ok: true };
      },
      getConfig: async () => ({ hasKey: true, apiKeyMasked: 'sk-***', baseUrl: 'https://api.x.ai/v1', source: 'config', profiles: [], activeProfileId: '', summaryModel: 'grok-3-mini' }),
      chat: async (req) => {
        window.__chatCalls.push({ botId: req.botId, jarvis: req.jarvis === true, last: (req.messages[req.messages.length - 1] || {}).content, count: req.messages.length });
        window.__lastStream = req.streamId;
        return { ok: true, streamId: req.streamId };
      },
      llmStop: () => ({ ok: true }),
      summarize: async () => ({ ok: false, message: 'mock 不做摘要' }),
      channelStatus: async () => ({}),
      listTasks: async () => ({ ok: true, tasks: [] }),
      getChannelAccess: async () => ({ ok: true, allowedChatIds: [] }),
      onDelta: (cb) => { window.__onDelta = cb; },
      onDone: (cb) => { window.__onDone = cb; },
      onError: (cb) => { window.__onError = cb; },
      onStatus: noop, onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop, onTaskPush: noop,
      onToolApproval: noop, onToolEvent: noop, onScreenUpdate: noop, onStateChanged: noop
    };
  });
  const finishTurn = async (text) => {
    await jvPage.evaluate((reply) => {
      const id = window.__lastStream;
      window.__onDelta({ streamId: id, text: reply });
      window.__onDone({ streamId: id, text: reply, model: 'grok-4' });
    }, text);
    await jvPage.waitForTimeout(260);
  };
  await jvPage.goto(FILE, { waitUntil: 'load' });
  await jvPage.waitForTimeout(420);
  check('全界面有「贾维斯」入口，且不是默认形态',
    await jvPage.locator('#btn-jarvis').count() === 1 &&
    await jvPage.locator('#btn-jarvis').innerText() === '\u8d3e\u7ef4\u65af' &&
    await jvPage.evaluate(() => document.body.dataset.jarvis) === 'false');
  await jvPage.click('#btn-jarvis');
  await jvPage.waitForTimeout(320);
  check('进来只剩一个对话：侧栏、配置栏、头部都收起，状态行亮起',
    await jvPage.evaluate(() => document.body.dataset.jarvis) === 'true' &&
    await jvPage.locator('#sidebar').isHidden() &&
    await jvPage.locator('#config-panel').isHidden() &&
    await jvPage.locator('#bot-header').isHidden() &&
    await jvPage.locator('#jarvis-bar').isVisible());
  const jvGeom = await jvPage.evaluate(() => {
    const main = document.querySelector('#main').getBoundingClientRect();
    const bar = document.querySelector('#jarvis-bar').getBoundingClientRect();
    return { mainX: main.x, mainW: main.width, vw: innerWidth, barY: bar.y, barW: bar.width };
  });
  check('主区域让出侧栏那 264px，状态行贴顶通宽',
    jvGeom.mainX === 0 && Math.round(jvGeom.mainW) === jvGeom.vw &&
    jvGeom.barY === 0 && Math.round(jvGeom.barW) === jvGeom.vw);
  await jvPage.screenshot({ path: path.join(DOCS, 'app-jarvis.png') });
  check('状态行说「待命」，输入框告诉你怎么退出',
    (await jvPage.locator('#jarvis-status').innerText()) === '\u5f85\u547d' &&
    /退出贾维斯/.test(await jvPage.locator('#chat-input').getAttribute('placeholder')));
  check('贾维斯是它自己那段对话：主对话的旧话不会出现在这里，空的时候说清这是贾维斯',
    /贾维斯/.test(await jvPage.locator('#messages').innerText()) &&
    !/主对话里的旧话/.test(await jvPage.locator('#messages').innerText()));

  await jvPage.fill('#chat-input', '贾维斯，今天最要紧的是什么？');
  await jvPage.press('#chat-input', 'Enter');
  await jvPage.waitForTimeout(320);
  const jvCall = await jvPage.evaluate(() => window.__chatCalls[window.__chatCalls.length - 1]);
  check('请求带着「这是贾维斯那段对话」的标记，并且上下文接的是贾维斯历史',
    jvCall && jvCall.jarvis === true && jvCall.last === '贾维斯，今天最要紧的是什么？');
  await finishTurn('先把这一轮的手尾收掉。');
  const jvAfter = await jvPage.evaluate(() => window.__saved.bots[0]);
  check('回答写进贾维斯会话，主对话一个字都没多',
    jvAfter.jarvis.messages.map((m) => m.text).join('|') === '贾维斯，今天最要紧的是什么？|先把这一轮的手尾收掉。' &&
    jvAfter.messages.length === 1 && jvAfter.messages[0].text === '主对话里的旧话');
  check('形态落盘了（重启能直接回到贾维斯）',
    await jvPage.evaluate(() => window.__saved.jarvis && window.__saved.jarvis.active === true));

  await jvPage.fill('#chat-input', '怎么退出贾维斯？');
  await jvPage.press('#chat-input', 'Enter');
  await jvPage.waitForTimeout(300);
  check('带「退出贾维斯」的提问不会被当成命令吞掉，照常发出去',
    await jvPage.evaluate(() => document.body.dataset.jarvis) === 'true' &&
    await jvPage.evaluate(() => window.__chatCalls.length) === 2);
  await finishTurn('点右上角「退出」，或者说一句「退出贾维斯」——整句才算。');

  await jvPage.fill('#chat-input', '退出贾维斯');
  await jvPage.press('#chat-input', 'Enter');
  await jvPage.waitForTimeout(320);
  check('一句「退出贾维斯」就回去了，不给命令本身留一条消息',
    await jvPage.evaluate(() => document.body.dataset.jarvis) === 'false' &&
    await jvPage.locator('#sidebar').isVisible() &&
    await jvPage.locator('#jarvis-bar').isHidden() &&
    await jvPage.evaluate(() => window.__saved.bots[0].jarvis.messages.length) === 4);
  check('回到主对话：贾维斯那段的话不会漏进主界面',
    /主对话里的旧话/.test(await jvPage.locator('#messages').innerText()) &&
    !/今天最要紧/.test(await jvPage.locator('#messages').innerText()));

  await jvPage.click('#btn-jarvis');
  await jvPage.waitForTimeout(320);
  check('再进来接得上刚才那段（不是重新开始）',
    /今天最要紧/.test(await jvPage.locator('#messages').innerText()) &&
    /手尾收掉/.test(await jvPage.locator('#messages').innerText()));
  await jvPage.reload({ waitUntil: 'load' });
  await jvPage.waitForTimeout(450);
  check('刷新后仍在贾维斯，历史还在',
    await jvPage.evaluate(() => document.body.dataset.jarvis) === 'true' &&
    /手尾收掉/.test(await jvPage.locator('#messages').innerText()) &&
    await jvPage.locator('#sidebar').isHidden());
  await jvPage.click('#jarvis-expand');
  await jvPage.waitForTimeout(260);
  check('「展开工作区」一步就能看到机器人和任务，不用先退出',
    await jvPage.locator('#org-drawer').isVisible());
  await jvPage.screenshot({ path: path.join(DOCS, 'app-jarvis-workspace.png') });
  await jvPage.click('#org-close');
  await jvPage.click('#jarvis-exit');
  await jvPage.waitForTimeout(520);
  check('「退出」按钮也回得去，且状态落盘为关',
    await jvPage.evaluate(() => document.body.dataset.jarvis) === 'false' &&
    await jvPage.evaluate(() => window.__saved.jarvis && window.__saved.jarvis.active === false));
  check('贾维斯 mock 无运行时错误', jvErrors.length === 0);
  await jvPage.close();

  /* --- 侧栏分组：只是列表怎么摆，删组不删机器人 --- */
  const gpPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const gpErrors = [];
  gpPage.on('pageerror', (e) => gpErrors.push('pageerror: ' + e.message));
  gpPage.on('console', (m) => { if (m.type() === 'error') gpErrors.push('console: ' + m.text()); });
  await gpPage.addInitScript(() => {
    const noop = () => {};
    const mk = (id, name, ts) => ({
      id, name, color: '#5b8cff', avatar: 'pal-peek', model: 'grok-4', temperature: 0.7,
      persona: '', toolsEnabled: false, groupId: null,
      channels: { telegram: { connected: false, token: '' } },
      messages: ts ? [{ role: 'user', text: '你好', ts }] : [],
      files: [], skills: [], memory: { profile: '', journal: [] }, summary: null, createdAt: 1
    });
    window.__saved = {
      version: 8, primaryBotId: 'bot_p', activeId: 'bot_p',
      groups: [{ id: 'g1', name: '工作', collapsed: false }],
      bots: [mk('bot_p', '主 bot', 0), mk('bot_a', '写作助手', Date.now() - 1000), mk('bot_b', '客服助手', Date.now() - 9000)],
      shared: { files: [], skills: [] }
    };
    window.__saved.bots[1].groupId = 'g1';
    window.__saved.bots[2].groupId = 'g1';
    try {
      const prev = sessionStorage.getItem('__openbot_groups_state');
      if (prev) window.__saved = JSON.parse(prev);
    } catch (e) {}
    window.grokbot = {
      isDesktop: true,
      loadState: async () => window.__saved,
      saveState: async (next) => {
        window.__saved = next;
        try { sessionStorage.setItem('__openbot_groups_state', JSON.stringify(next)); } catch (e) {}
        return { ok: true };
      },
      getConfig: async () => ({ hasKey: false, apiKeyMasked: '', baseUrl: 'https://api.x.ai/v1', source: 'none', profiles: [], activeProfileId: '' }),
      channelStatus: async () => ({}),
      getChannelAccess: async () => ({ ok: true, allowedChatIds: [] }),
      listTasks: async () => ({ ok: true, tasks: [] }),
      onDelta: noop, onDone: noop, onError: noop, onStatus: noop,
      onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop, onTaskPush: noop
    };
  });
  await gpPage.goto(FILE, { waitUntil: 'load' });
  await gpPage.waitForTimeout(500);
  const gpSide = () => gpPage.locator('#sidebar').innerText();
  check('分组：主 bot 仍在最上面，组头在它下面',
    await gpPage.evaluate(() => {
      const first = document.querySelector('#bot-list .bot-item');
      return first && first.dataset.id === 'bot_p';
    }) &&
    (await gpPage.locator('.bot-group-head').first().innerText()).includes('工作'));
  check('分组：组头报这一组有几个机器人',
    (await gpPage.locator('.bot-group-head .gcount').first().innerText()) === '2');
  check('分组：组内按最近活跃排序（刚说过话的在前面）',
    await gpPage.evaluate(() => Array.from(document.querySelectorAll('.bot-group-body .bot-item')).map((el) => el.dataset.id).join(',') ) === 'bot_a,bot_b');
  check('分组：全都有组时不再画「未分组」段',
    (await gpPage.locator('.bot-group-label').count()) === 0);

  // 折叠：点组头就收起，主 bot 不受影响；收起状态要落盘
  await gpPage.locator('.bot-group-head').first().click();
  await gpPage.waitForTimeout(160);
  check('分组：点一下收起，组内机器人看不到了',
    (await gpPage.locator('.bot-group').first().getAttribute('class')).includes('collapsed') &&
    (await gpPage.locator('.bot-group-body .bot-item').first().isHidden()));
  check('分组：收起不影响主 bot 的位置', await gpPage.locator('.bot-item[data-id="bot_p"]').isVisible());
  await gpPage.waitForTimeout(400);
  check('分组：收起状态写进了快照（重启还记得）',
    await gpPage.evaluate(() => window.__saved.groups[0].collapsed === true));
  await gpPage.reload({ waitUntil: 'load' });
  await gpPage.waitForTimeout(500);
  check('分组：刷新后仍然是收着的，说明状态真的落盘了',
    (await gpPage.locator('.bot-group').first().getAttribute('class')).includes('collapsed') &&
    await gpPage.locator('.bot-group-body .bot-item').first().isHidden());
  await gpPage.locator('.bot-group-head').first().click();
  await gpPage.waitForTimeout(160);

  // 通过配置面板把机器人换组：主 bot 那一栏是只读的
  await gpPage.click('.bot-item[data-id="bot_a"]');
  await gpPage.click('#toggle-config');
  await gpPage.waitForTimeout(200);
  check('分组：配置面板里有「分组」一栏，当前是「工作」',
    (await gpPage.locator('#cfg-group').count()) === 1 &&
    (await gpPage.locator('#cfg-group').inputValue()) === 'g1');
  await gpPage.click('.bot-item[data-id="bot_p"]');
  await gpPage.waitForTimeout(200);
  check('分组：主 bot 的分组是灰的（它固定在最上面）',
    await gpPage.locator('#cfg-group').isDisabled() &&
    /不参与分组/.test(await gpPage.locator('#config-panel').innerText()));

  // 新建分组：点「+ 分组」直接进改名状态
  await gpPage.click('#btn-new-group');
  await gpPage.waitForTimeout(160);
  check('分组：新建后直接给你改名字（默认名本来就要改）',
    (await gpPage.locator('#group-name-input').count()) === 1 &&
    (await gpPage.locator('#group-name-input').isVisible()));
  await gpPage.fill('#group-name-input', '生活');
  await gpPage.press('#group-name-input', 'Enter');
  await gpPage.waitForTimeout(220);
  check('分组：新组出现在侧栏，里面是空的',
    (await gpPage.locator('.bot-group-head').count()) === 2 &&
    (await gpPage.locator('.bot-group').nth(1).innerText()).includes('生活') &&
    /空的/.test(await gpPage.locator('.bot-group-body').nth(1).innerText()));
  await gpPage.screenshot({ path: path.join(DOCS, 'app-groups.png') });

  // 重名：拒绝，保留原来的名字，不产生第二个同名组
  await gpPage.locator('.bot-group-head').nth(1).hover();
  await gpPage.locator('.bot-group').nth(1).locator('.group-act[data-gact="rename"]').click();
  await gpPage.fill('#group-name-input', '工作');
  await gpPage.press('#group-name-input', 'Enter');
  await gpPage.waitForTimeout(220);
  check('分组：重名被拒，不会出现两个「工作」',
    (await gpPage.locator('.bot-group-head').count()) === 2 &&
    !(await gpPage.locator('.bot-group').nth(1).innerText()).includes('工作'));

  // 删除分组：组没了，机器人一个不少，全部回到未分组
  const gpBefore = await gpPage.locator('.bot-item').count();
  await gpPage.locator('.bot-group-head').nth(1).hover();
  await gpPage.locator('.bot-group').nth(1).locator('.group-act[data-gact="delete"]').click();
  await gpPage.waitForTimeout(300);
  check('分组：删掉空组后只剩一个组',
    (await gpPage.locator('.bot-group-head').count()) === 1);
  await gpPage.locator('.bot-group-head').first().hover();
  await gpPage.locator('.bot-group').first().locator('.group-act[data-gact="delete"]').click();
  await gpPage.waitForTimeout(400);
  check('分组：删组不删机器人，一个都没少',
    (await gpPage.locator('.bot-item').count()) === gpBefore &&
    await gpPage.evaluate(() => window.__saved.bots.length === 3));
  check('分组：组没了以后回到那时的普通列表（没有组头、没有「未分组」标题）',
    (await gpPage.locator('.bot-group-head').count()) === 0 &&
    (await gpPage.locator('.bot-group-label').count()) === 0 &&
    await gpPage.evaluate(() => window.__saved.groups.length === 0));
  check('分组：那个机器人也真的回到未分组（不是还挂着一个不存在的组）',
    await gpPage.evaluate(() => window.__saved.bots.every((b) => !b.groupId)));
  check('分组 mock 无运行时错误', gpErrors.length === 0);

  // ---- 主 bot 控制台：数字口径 ----
  // 真机里 window.grokbot 是 contextBridge 暴露的冻结对象（改不动，也不该能改），
  // 所以「拿不到事实时写未知」这条只能在浏览器这边伪造一次读失败来验；
  // 界面代码是同一份（renderer/openbot-primary-console.js）。
  const pcCells = () => gpPage.evaluate(() => Array.prototype.map.call(
    document.querySelectorAll('#primary-console .pc-cell'),
    (el) => ({
      label: (el.querySelector('.pc-label') || {}).textContent || '',
      value: (el.querySelector('.pc-num') || {}).textContent || '',
      unknown: el.classList.contains('unknown')
    })
  ));
  await gpPage.evaluate(() => {
    window.grokbot.primaryConsole = async () => ({ ok: true, facts: { bots: 3, running: 0, queued: 0, channels: 0 } });
    window.OpenBotPrimaryConsoleUi.refresh(true);
  });
  await gpPage.waitForTimeout(150);
  let pcNow = await pcCells();
  check('主 bot 控制台：三格数字来自主进程事实（不是界面自己数的）',
    pcNow.length === 3 && pcNow.map((c) => c.value).join(',') === '3,0,0');
  check('主 bot 控制台：没接渠道时写 0（这是事实，不是「不知道」）',
    pcNow[2].value === '0' && pcNow[2].unknown === false);

  await gpPage.evaluate(() => {
    window.grokbot.primaryConsole = async () => ({ ok: true, facts: { bots: 3, running: null, queued: null, channels: 0 } });
    window.OpenBotPrimaryConsoleUi.refresh(true);
  });
  await gpPage.waitForTimeout(150);
  pcNow = await pcCells();
  check('主 bot 控制台：读不到的格子写「未知」，另外两格照旧给真数',
    pcNow[0].value === '3' && pcNow[1].value === '未知' && pcNow[1].unknown === true && pcNow[2].value === '0');
  check('主 bot 控制台：有未知时状态是 warn（看不见就不画成安稳）',
    await gpPage.evaluate(() => document.getElementById('primary-console').dataset.tone === 'warn'));

  await gpPage.evaluate(() => {
    window.grokbot.primaryConsole = () => Promise.reject(new Error('boom'));
    window.OpenBotPrimaryConsoleUi.refresh(true);
  });
  await gpPage.waitForTimeout(200);
  pcNow = await pcCells();
  check('主 bot 控制台：IPC 抛错时整条变未知（不沿用上一次的旧数字）',
    pcNow.length === 3 && pcNow.every((c) => c.unknown));

  await gpPage.click('.bot-item[data-id="bot_a"]');
  await gpPage.waitForTimeout(200);
  check('主 bot 控制台：换到别人的会话就收起',
    await gpPage.evaluate(() => document.getElementById('primary-console').classList.contains('hidden')));
  await gpPage.close();

  /* --- 发车前的花费量级：能算就算，算不出就明说 --- */
  const cost = await page.evaluate(() => {
    const read = (id) => { const el = document.getElementById(id); return { text: el.textContent, hidden: el.hidden }; };
    window.OpenBotSpendUi.render({ tokens: 1200, rates: null });
    const noPrice = read('composer-cost');
    window.OpenBotSpendUi.render({ tokens: 1200, rates: { in: 2, out: 8 } });
    const priced = read('composer-cost');
    const jarvis = read('jarvis-cost');
    window.OpenBotSpendUi.refresh();
    return { noPrice, priced, jarvis };
  });
  check('发车前没填价格：明说估不出，不显示「约 ¥0」',
    !cost.noPrice.hidden && /估不出/.test(cost.noPrice.text) && !/¥0/.test(cost.noPrice.text));
  check('发车前填了价格：给量级，并写明回复是按 500 tokens 估的',
    !cost.priced.hidden && /约 ¥/.test(cost.priced.text) && /500/.test(cost.priced.text));
  check('同一句话也出现在贾维斯状态行（只剩对话时仍看得到）',
    cost.jarvis.text === cost.priced.text && !cost.jarvis.hidden);

  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(450);
  await shot('app-chat-v1.png');
  await page.click('#header-more-toggle');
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
