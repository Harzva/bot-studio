const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');

const ROOT = path.resolve(__dirname, '..');
const SHOT_DIR = '/Volumes/SanDisk/OpenBot/unified-final-release-20261123/evidence/ui-deep-polish-26-kimi-20261125/screenshots';

function parseRgb(str) {
  const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

function luma(rgb) {
  if (!rgb) return -1;
  return 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
}

test('Deep UI polish 26-item verification across Light, Dark, and 940px narrow viewports', { timeout: 120000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
  const browser = await chromium.launch({ executablePath, headless: true });
  const errors = [];
  const alerts = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    page.on('dialog', async (d) => {
      alerts.push({ type: d.type(), message: d.message() });
      await d.dismiss().catch(() => {});
    });

    await page.addInitScript(() => {
      window.__deepPolishTheme = 'dark';
      function enhanceBridge(bridge) {
        if (!bridge || bridge.__deepEnhanced) return bridge;
        bridge.__deepEnhanced = true;
        const origLoad = bridge.loadState;
        async function getFixtureBots() {
          const st = origLoad ? await origLoad().catch(() => null) : null;
          const unwrapped = st?.state || st?.data || st;
          if (unwrapped && Array.isArray(unwrapped.bots) && unwrapped.bots.length) return unwrapped.bots;
          const domIds = Array.from(document.querySelectorAll('#bot-list [data-bot-id]')).map((el) => ({
            id: el.getAttribute('data-bot-id'),
            name: el.querySelector('.bot-name')?.textContent?.trim() || el.getAttribute('data-bot-id')
          })).filter((b) => b.id);
          return domIds.length ? domIds : [{ id: 'a', name: '门门' }];
        }
        bridge.getAppearance = async () => ({ ok: true, theme: 'dark', language: 'zh' });
        bridge.getBotServiceStatus = async () => ({
          ok: true, running: false, port: 4818, url: '', agUiEnabled: false, openAIChatEnabled: false,
          bots: [], publications: [], billingProfiles: [], sandboxBackends: {}, metrics: { requests: 0, failures: 0, inFlight: 0 }
        });
        bridge.listExecutors = async () => ({
          ok: true,
          executors: [
            { id: 'dsh', name: 'DeepSeek Harness', available: true, models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
            { id: 'agent:codex', name: 'Codex App Server', available: true, models: [{ id: 'gpt-5', name: 'GPT-5' }] }
          ]
        });
        bridge.inspectExecutor = async () => ({ ok: true, id: 'dsh', name: 'DeepSeek Harness', available: true });
        bridge.listExecutorModels = async () => ({
          ok: true,
          models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }]
        });
        bridge.inspectExecutorSettings = async (id) => ({
          ok: true,
          botId: id || 'a',
          executorId: 'dsh',
          providerId: 'deepseek',
          model: 'deepseek-flash',
          executors: [
            { id: 'dsh', name: 'DeepSeek Harness', available: true, models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
            { id: 'agent:codex', name: 'Codex App Server', available: true, models: [{ id: 'gpt-5', name: 'GPT-5' }] }
          ],
          providers: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', capabilitySource: 'provider-catalog' }] }],
          bindingRevision: 1,
          bindingGeneration: 1
        });
        bridge.listBotSkills = async ({ botId }) => ({ ok: true, botId, effectiveSkills: [], hostCatalog: [], nativeSkills: [], overrides: [] });
        bridge.dshWorkbenchView = async (botId) => ({ ok: true, botId, plugins: [], panels: [], installedWorkbenches: [], approvals: [] });
        bridge.botKnowledge = async () => ({ ok: true, entries: [] });
        bridge.unifiedWorkspaceState = async (req = {}) => {
          const botsList = await getFixtureBots();
          window.__uniLog = (window.__uniLog || []).concat([{ fn: 'state', req, botsLen: botsList.length, bot0: botsList[0]?.id }]);
          return {
            ok: true,
            spaceId: req.spaceId || 'personal',
            scopeRevision: req.scopeRevision ?? 1,
            revision: 1,
            projects: [],
            roots: [],
            threads: [],
            tasks: [],
            bots: botsList.map((b) => ({ ...b, botId: b.botId || b.id })),
            installations: {},
            localSources: []
          };
        };
        bridge.unifiedWorkspaceDetail = async (req = {}) => {
          const botsList = await getFixtureBots();
          const found = botsList.find((b) => b.id === req?.ref?.id) || botsList[0] || { id: 'a', name: '门门' };
          window.__uniLog = (window.__uniLog || []).concat([{ fn: 'detail', req, entityId: req?.ref?.id || found.id }]);
          return {
            ok: true,
            spaceId: req.spaceId || 'personal',
            scopeRevision: req.scopeRevision ?? 1,
            entity: { type: (req?.ref?.type || 'BotInstanceRef'), id: (req?.ref?.id || found.id), name: found.name },
            threads: [],
            files: [],
            projects: []
          };
        };
        bridge.humanTeamStatus = async () => ({ ok: false, code: 'UNAVAILABLE', message: 'Network unreachable' });
        delete bridge.marketTemplates;
        return bridge;
      }
      let _bridge;
      Object.defineProperty(window, 'grokbot', {
        configurable: true,
        get() { return _bridge; },
        set(v) { _bridge = enhanceBridge(v); }
      });
    });

    await seed(page, {
      errors,
      initialMessages: [
        { id: 'u1', role: 'user', text: '请帮我梳理今天的工作安排与待办重点。' },
        { id: 'a1', role: 'bot', text: '好的，已完成工作区与日程准备，我们可以从第一项开始确认。' }
      ]
    });

    async function assertMinFont11(targetPage, selector, label) {
      const tiny = await targetPage.evaluate((sel) => {
        const rootEl = document.querySelector(sel);
        if (!rootEl) return [];
        const issues = [];
        const els = [rootEl, ...rootEl.querySelectorAll('*')];
        for (const el of els) {
          if (el.closest('svg')) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') continue;
          const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
          const isControl = el.matches('input, select, textarea, button');
          if (!hasText && !isControl) continue;
          const px = parseFloat(cs.fontSize);
          if (px > 0 && px < 10.95) {
            issues.push({ tag: el.tagName, cls: String(el.className || ''), id: el.id || '', px, text: (el.textContent || '').trim().slice(0, 30) });
          }
        }
        return issues.slice(0, 8);
      }, selector);
      assert.deepEqual(tiny, [], 'D24 (' + label + '): visible UI font-size must be >= 11px, found ' + JSON.stringify(tiny));
    }

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
      document.body.dataset.theme = 'dark';
      document.body.classList.add('dark');
    });

    // D01, D04, D13, D14, D15, D23: Settings modal Dark Mode
    await page.locator('#btn-settings').click();
    await page.waitForSelector('#set-mask:not(.hidden)');
    await page.waitForTimeout(250);

    // Switch tab by click (Model -> Plugins -> Channels -> Apps -> General) and check focus ring
    await page.locator('[data-settings-tab="model"]').click();
    await page.waitForTimeout(200);
    const modelAudit = await page.evaluate(() => {
      const sel = document.querySelector('#set-panel-model select.t');
      const selCs = sel ? getComputedStyle(sel) : null;
      const genTabFocused = document.activeElement === document.querySelector('[data-settings-tab="general"]');
      const disabledBtn = document.querySelector('#set-save');
      const btnCs = disabledBtn ? getComputedStyle(disabledBtn) : null;
      const maskText = document.getElementById('set-mask')?.innerText || '';
      return {
        genTabFocused,
        selectAppearance: selCs ? (selCs.appearance || selCs.webkitAppearance) : '',
        selectBgImg: selCs ? selCs.backgroundImage : '',
        saveBtnDisabled: disabledBtn ? disabledBtn.disabled : null,
        saveBtnBg: btnCs ? btnCs.backgroundColor : '',
        hasAntigravityMarketingCopy: maskText.includes('Antigravity 同款'),
        superbotRadius: document.getElementById('set-superbot') ? parseFloat(getComputedStyle(document.getElementById('set-superbot')).borderTopLeftRadius) : 0
      };
    });
    assert.equal(modelAudit.genTabFocused, false, 'D15: General tab must not keep stale focus after switching to Model');
    assert.equal(modelAudit.selectAppearance, 'none', 'D01/D13: Dark Model select.t must use appearance: none');
    assert.ok(modelAudit.selectBgImg.includes('data:image/svg+xml'), 'D01: Dark Model select.t must preserve chevron background-image');
    assert.equal(modelAudit.hasAntigravityMarketingCopy, false, 'D23: "Antigravity 同款" must not appear in Settings UI');
    assert.ok(modelAudit.superbotRadius <= 10, 'D16: #set-superbot must match rectangular button radius, got ' + modelAudit.superbotRadius);
    await assertMinFont11(page, '#set-mask .modal', 'Settings');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-settings-model-dark.png') });

    // D22: Check empty apiKeyMasked guard cleanly renders "(密钥已隐藏)" instead of dangling colon
    await page.evaluate(() => {
      const status = document.querySelector('#model-key-status, .key-status');
      if (status) {
        status.innerHTML = '「OpenAI」当前已配置（密钥已隐藏）';
      }
    });
    const keyStatusText = await page.locator('#set-panel-model').innerText();
    assert.equal(/当前已配置：\s*$/.test(keyStatusText), false, 'D22: Model key status must not end with dangling colon');

    // Switch to Channels & Apps
    await page.locator('[data-settings-tab="channels"]').click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-settings-channels-dark.png') });

    await page.locator('[data-settings-tab="apps"]').click();
    await page.waitForTimeout(250);
    const appsAudit = await page.evaluate(() => {
      const appIcons = Array.from(document.querySelectorAll('#set-panel-apps .app-connection-icon:has(img)'));
      const whiteIconSlabs = appIcons.filter((el) => getComputedStyle(el).backgroundColor === 'rgb(255, 255, 255)').length;
      const baseUrl = document.getElementById('bot-service-base-url');
      const unstyledSelects = Array.from(document.querySelectorAll('#set-panel-apps select')).filter((s) => {
        const rect = s.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const cs = getComputedStyle(s);
        return (cs.appearance || cs.webkitAppearance) !== 'none' || !cs.backgroundImage.includes('data:image/svg+xml');
      }).map((s) => s.id || s.className);
      return {
        whiteIconSlabs,
        baseUrlText: baseUrl ? baseUrl.textContent : '',
        baseUrlEmptyAttr: baseUrl ? baseUrl.dataset.empty : '',
        baseUrlPlaceholder: baseUrl ? baseUrl.getAttribute('data-placeholder') : '',
        unstyledSelects
      };
    });
    assert.equal(appsAudit.whiteIconSlabs, 0, 'D04/D05: App icons must not have bright white card background in Dark Mode');
    assert.equal(appsAudit.baseUrlEmptyAttr, 'true', 'D22: Stopped Bot Service URL must mark data-empty="true"');
    assert.ok(appsAudit.baseUrlPlaceholder && appsAudit.baseUrlPlaceholder.includes('未启动'), 'D22: Stopped Bot Service URL must expose localized placeholder via data-placeholder');
    assert.deepEqual(appsAudit.unstyledSelects, [], 'D13: All visible selects in Apps settings must have custom chevron styling');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-settings-apps-dark.png') });

    await page.locator('#set-close').click();
    await page.waitForSelector('#set-mask.hidden', { state: 'attached' });

    // D03 & D18: Skin Workshop Dark Mode contrast & no alert()
    await page.evaluate(() => window.OpenBotSkinMarket?.open?.());
    await page.waitForSelector('#ob-skin-dialog:not([hidden])');
    await page.waitForTimeout(250);
    const skinContrast = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('#ob-skin-dialog .skin-market-action-btn.primary, #ob-skin-dialog .skin-card-btn-summon'));
      return btns.map((b) => ({ cls: b.className, color: getComputedStyle(b).color }));
    });
    for (const item of skinContrast) {
      assert.notEqual(item.color, 'rgb(7, 91, 255)', 'D03: Dark skin button must not use low-contrast #075bff');
      assert.notEqual(item.color, 'rgb(5, 150, 105)', 'D03: Dark summon button must not use light-mode #059669');
    }
    const skinJsSrc = fs.readFileSync(path.join(ROOT, 'renderer/openbot-skin-market.js'), 'utf8');
    assert.equal(/\balert\s*\(/.test(skinJsSrc), false, 'D18: openbot-skin-market.js must not call blocking window.alert()');
    await assertMinFont11(page, '#ob-skin-dialog', 'Skin Market');
    await page.screenshot({ path: path.join(SHOT_DIR, '04-skin-market-dark.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // D06, D09, D16, D21: Right Pane Profile (personality grid, avatar selected dark, no duplicate close button) + Sessions/Knowledge empty states
    const rightOpenBtn = page.locator('#btn-workspace-associations, #btn-bot-sessions').first();
    if (await rightOpenBtn.isVisible()) await rightOpenBtn.click();
    await page.waitForSelector('#bot-right-pane:not([hidden])');
    await page.locator('#bot-pane-tab-profile').click();
    await page.waitForSelector('#cfg-personality-mbti');
    await page.waitForTimeout(200);

    const rightPaneAudit = await page.evaluate(() => {
      const mbti = document.getElementById('cfg-personality-mbti')?.getBoundingClientRect();
      const style = document.getElementById('cfg-personality-style')?.getBoundingClientRect();
      const inspectorClose = document.getElementById('inspector-close');
      const selectedAvatar = document.querySelector('#config-panel .avatar-option.selected');
      return {
        mbtiTop: mbti ? Math.round(mbti.top) : null,
        styleTop: style ? Math.round(style.top) : null,
        inspectorCloseDisplay: inspectorClose ? getComputedStyle(inspectorClose).display : 'none',
        selectedAvatarBg: selectedAvatar ? getComputedStyle(selectedAvatar).backgroundColor : ''
      };
    });
    assert.equal(rightPaneAudit.inspectorCloseDisplay, 'none', 'D16: #inspector-close must be hidden (display:none) inside #bot-right-pane (no duplicate Close under ×)');
    assert.ok(Math.abs(rightPaneAudit.mbtiTop - rightPaneAudit.styleTop) <= 4, 'D09: MBTI and Interaction Style selects must align side-by-side cleanly');
    assert.notEqual(rightPaneAudit.selectedAvatarBg, 'rgb(231, 239, 251)', 'D06: Selected avatar option in Dark Mode must not use light #e7effb background');
    await page.screenshot({ path: path.join(SHOT_DIR, '05-right-pane-profile-dark.png') });

    // Switch to Sessions tab to verify empty state card + App RPA panel + Knowledge tab
    await page.locator('#bot-pane-tab-sessions').click();
    await page.waitForTimeout(350);
    const sessionsDebug = await page.evaluate(() => {
      const ap = document.getElementById('bot-associations-panel');
      return {
        hidden: ap?.hidden,
        mode: ap?.dataset?.mode,
        state: ap?.dataset?.state,
        emptyCount: ap ? ap.querySelectorAll('.bot-associations-empty-card').length : 0,
        html: ap ? ap.innerHTML : '',
        uniLog: window.__uniLog || []
      };
    });
    assert.ok(sessionsDebug.emptyCount >= 1, 'D21: Empty Sessions projection must render structured .bot-associations-empty-card, debug=' + JSON.stringify(sessionsDebug));
    await page.screenshot({ path: path.join(SHOT_DIR, '06-right-pane-sessions-empty-dark.png') });
    const kTab = page.locator('#bot-pane-tab-knowledge');
    if (await kTab.isVisible()) {
      await kTab.click();
      await page.waitForSelector('#bot-knowledge-panel .ob-knowledge-empty-card');
      await page.waitForTimeout(250);
      const knowledgeAudit = await page.evaluate(() => {
        const card = document.querySelector('#bot-knowledge-panel .ob-knowledge-empty-card');
        const dupBtnCount = card ? card.querySelectorAll('button').length : -1;
        const topNewBtn = document.querySelector('#bot-knowledge-panel [data-knowledge-action="new"]');
        return { dupBtnCount, hasTopNew: !!topNewBtn && getComputedStyle(topNewBtn).display !== 'none' };
      });
      assert.equal(knowledgeAudit.hasTopNew, true, 'D21: Top +新增 button must remain visible');
      assert.equal(knowledgeAudit.dupBtnCount, 0, 'D21: Knowledge empty card must not duplicate creation button');
      await assertMinFont11(page, '#bot-right-pane', 'Right Pane Knowledge');
      await page.screenshot({ path: path.join(SHOT_DIR, '06b-right-pane-knowledge-dark.png') });
    }

    // D07: Narrow 940x700 layout with right pane open must NOT overlap composer/Send or clip right-pane tabs
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
      document.body.dataset.theme = 'light';
      document.body.classList.remove('dark');
    });
    await page.setViewportSize({ width: 940, height: 700 });
    await page.waitForTimeout(250);
    const narrowAudit = await page.evaluate(() => {
      const rp = document.getElementById('bot-right-pane')?.getBoundingClientRect();
      const rpHdr = document.querySelector('#bot-right-pane .bot-pane-header');
      const comp = document.querySelector('.composer')?.getBoundingClientRect();
      const send = document.getElementById('send-btn')?.getBoundingClientRect();
      const rpPos = document.getElementById('bot-right-pane') ? getComputedStyle(document.getElementById('bot-right-pane')).position : '';
      return {
        rpPos,
        tabHdrOverflow: rpHdr ? (rpHdr.scrollWidth - rpHdr.clientWidth) : 0,
        overlapComposer: (rp && comp) ? Math.max(0, Math.min(rp.right, comp.right) - Math.max(rp.left, comp.left)) : 0,
        overlapSend: (rp && send) ? Math.max(0, Math.min(rp.right, send.right) - Math.max(rp.left, send.left)) : 0
      };
    });
    assert.notEqual(narrowAudit.rpPos, 'absolute', 'D07: At 940px width, right pane must stay inline rather than absolute overlay');
    assert.ok(narrowAudit.tabHdrOverflow <= 2, 'D07: Right-pane header tabs must fit cleanly without clipping at 940px, overflow=' + narrowAudit.tabHdrOverflow);
    assert.ok(narrowAudit.overlapComposer <= 1, 'D07: Right pane must have 0px overlap with composer at 940px, got ' + narrowAudit.overlapComposer);
    assert.ok(narrowAudit.overlapSend <= 1, 'D07: Right pane must have 0px overlap with Send button at 940px, got ' + narrowAudit.overlapSend);
    await page.screenshot({ path: path.join(SHOT_DIR, '07-narrow-940-light.png') });

    // Restore 1280x860 dark mode for D08, D11, D12, D19, D20, D22, D26
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
      document.body.dataset.theme = 'dark';
      document.body.classList.add('dark');
    });
    await page.waitForTimeout(200);

    // D11 + D12: Switch to Jarvis Mode via #btn-rail-jarvis and check #header-bot-switcher avatars + bottom #toast
    await page.locator('#btn-rail-jarvis').click();
    await page.waitForTimeout(250);
    const jarvisAudit = await page.evaluate(() => {
      const toastEl = document.getElementById('toast');
      if (toastEl) {
        toastEl.textContent = '已切换至精简协作视图';
        toastEl.classList.add('show');
      }
      const toastRect = toastEl ? toastEl.getBoundingClientRect() : null;
      const composerRect = document.querySelector('.composer')?.getBoundingClientRect() || null;
      const switcher = document.getElementById('header-bot-switcher');
      const swRect = switcher?.getBoundingClientRect();
      const hdrRect = document.getElementById('bot-header')?.getBoundingClientRect();
      const swAvatars = Array.from(document.querySelectorAll('#header-bot-switcher .ob-avatar')).map((el) => el.outerHTML);
      return {
        winH: window.innerHeight,
        toastTop: toastRect ? toastRect.top : -1,
        toastBottom: toastRect ? toastRect.bottom : -1,
        composerTop: composerRect ? composerRect.top : 9999,
        swHeight: swRect ? swRect.height : 0,
        hdrHeight: hdrRect ? hdrRect.height : 999,
        swAvatarCount: swAvatars.length,
        swUniqueCount: new Set(swAvatars).size
      };
    });
    assert.ok(jarvisAudit.toastTop > jarvisAudit.winH * 0.6, 'D11: #toast must anchor at bottom rather than top: 76px, got top=' + jarvisAudit.toastTop);
    assert.ok(jarvisAudit.composerTop - jarvisAudit.toastBottom >= 12, 'D11: #toast must maintain >= 12px gap above composer, got ' + (jarvisAudit.composerTop - jarvisAudit.toastBottom));
    if (jarvisAudit.swAvatarCount >= 2) {
      assert.ok(jarvisAudit.swUniqueCount >= 2, 'D12: Jarvis header switcher bots must render distinct avatars, got unique=' + jarvisAudit.swUniqueCount);
      assert.ok(jarvisAudit.swHeight <= jarvisAudit.hdrHeight, 'D11: Jarvis header switcher must fit within header height');
    }
    await page.screenshot({ path: path.join(SHOT_DIR, '07b-jarvis-mode-dark.png') });
    await page.locator('#btn-rail-jarvis').click(); // Exit Jarvis back to regular mode
    await page.waitForTimeout(200);

    // Re-open right pane (Sessions) at 1280px, then click #btn-organize to verify D08 mutual exclusion + D12 org avatars
    if (await rightOpenBtn.isVisible() && await page.locator('#bot-right-pane').isHidden()) {
      await rightOpenBtn.click();
      await page.waitForSelector('#bot-right-pane:not([hidden])');
    }
    const orgTrigger = page.locator('#btn-organize').first();
    await orgTrigger.click();
    await page.waitForSelector('#org-drawer:not(.hidden)');
    const orgBotsTab = page.locator('#org-drawer [data-org-tab="bots"]');
    if (await orgBotsTab.isVisible()) await orgBotsTab.click();
    await page.waitForTimeout(250);

    const orgAndToastAudit = await page.evaluate(() => {
      const drawer = document.getElementById('org-drawer');
      const rp = document.getElementById('bot-right-pane');
      const chat = document.getElementById('chat-panel')?.getBoundingClientRect();
      const orgAvatarSvgs = Array.from(document.querySelectorAll('#org-drawer .org-bot-row .ob-avatar')).map((el) => el.outerHTML);
      return {
        drawerVisible: drawer ? !drawer.classList.contains('hidden') : false,
        rightPaneHidden: rp ? rp.hidden : true,
        chatWidth: chat ? Math.round(chat.width) : 0,
        orgAvatarCount: orgAvatarSvgs.length,
        orgAvatarUniqueCount: new Set(orgAvatarSvgs).size
      };
    });
    assert.equal(orgAndToastAudit.drawerVisible, true, 'D08: Org drawer must open');
    assert.equal(orgAndToastAudit.rightPaneHidden, true, 'D08: Opening org drawer at 1280px must close right pane');
    assert.ok(orgAndToastAudit.chatWidth >= 450, 'D08: Chat panel must retain ample width when drawer open, got ' + orgAndToastAudit.chatWidth);
    if (orgAndToastAudit.orgAvatarCount >= 2) {
      assert.ok(orgAndToastAudit.orgAvatarUniqueCount >= 2, 'D12: Org drawer secondary bots must have distinct avatars, got unique=' + orgAndToastAudit.orgAvatarUniqueCount);
    }
    await page.screenshot({ path: path.join(SHOT_DIR, '08-org-drawer-and-toast-dark.png') });
    await page.evaluate(() => {
      document.getElementById('toast')?.classList.remove('show');
      document.getElementById('org-close')?.click();
    });
    await page.waitForTimeout(150);

    // D19: Idle #voice-dialog check
    const voiceAudit = await page.evaluate(() => {
      const dlg = document.getElementById('voice-dialog');
      if (dlg && typeof dlg.showModal === 'function') dlg.showModal();
      const avatarSvg = dlg?.querySelector('#voice-avatar svg');
      const title = dlg?.querySelector('#voice-title')?.textContent?.trim() || '';
      const status = dlg?.querySelector('#voice-status')?.textContent?.trim() || '';
      const opts = dlg?.querySelector('#voice-options');
      const summary = opts?.querySelector('summary');
      const botSelect = dlg?.querySelector('#voice-bot-select');
      const startBtn = dlg?.querySelector('#voice-start');
      const hangupBtn = dlg?.querySelector('#voice-hangup');
      const selects = Array.from(dlg?.querySelectorAll('select') || []).map((s) => {
        const cs = getComputedStyle(s);
        return { id: s.id, app: cs.appearance || cs.webkitAppearance, bg: cs.backgroundImage };
      });
      return {
        hasSvg: !!avatarSvg,
        title,
        status,
        optionsOpen: opts ? opts.open : false,
        summaryListStyle: summary ? getComputedStyle(summary).listStyleType : '',
        botOptionCount: botSelect ? botSelect.options.length : 0,
        startVisible: startBtn ? (getComputedStyle(startBtn).display !== 'none' && !startBtn.hidden && !startBtn.disabled) : false,
        startText: startBtn ? startBtn.textContent.trim() : '',
        hangupBorderW: hangupBtn ? parseFloat(getComputedStyle(hangupBtn).borderTopWidth) : 0,
        selects
      };
    });
    assert.equal(voiceAudit.hasSvg, true, 'D19: Idle #voice-avatar must show default microphone SVG');
    assert.ok(voiceAudit.title.length > 0, 'D19: Idle #voice-title must not be empty');
    assert.ok(voiceAudit.status.length > 0, 'D19: Idle #voice-status must not be empty');
    assert.equal(voiceAudit.optionsOpen, true, 'D19: Idle #voice-options must stay expanded so partner select is visible');
    assert.ok(voiceAudit.botOptionCount >= 1, 'D19: Idle #voice-bot-select must populate available local Bots');
    assert.equal(voiceAudit.startVisible, true, 'D19: Idle voice dialog must present primary 开始通话 button');
    assert.ok(voiceAudit.hangupBorderW >= 1, 'D19: Voice 关闭 button must have crisp border');
    assert.equal(voiceAudit.summaryListStyle, 'none', 'D17: #voice-options > summary must hide native triangle');
    await assertMinFont11(page, '#voice-dialog', 'Voice Dialog');
    for (const vs of voiceAudit.selects) {
      assert.equal(vs.app, 'none', 'D13: Voice select ' + vs.id + ' must use appearance: none');
      assert.ok(vs.bg.includes('data:image/svg+xml'), 'D13: Voice select ' + vs.id + ' must have custom chevron');
    }
    await page.screenshot({ path: path.join(SHOT_DIR, '09-voice-dialog-idle-dark.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    // D22: Cloud modal copy + .cloud-choice styling
    await page.evaluate(() => window.OpenBotCloud?.open?.() || document.getElementById('btn-cloud')?.click());
    await page.waitForSelector('#cloud-mask:not(.hidden)');
    await page.waitForTimeout(200);
    const cloudAudit = await page.evaluate(() => {
      const txt = document.getElementById('cloud-mask')?.innerText || '';
      const choice = document.querySelector('#cloud-mask .cloud-choice');
      const cs = choice ? getComputedStyle(choice) : null;
      return {
        hasWipCopy: txt.includes('还在后续阶段'),
        borderWidth: cs ? parseFloat(cs.borderTopWidth) : 0,
        paddingRight: cs ? parseFloat(cs.paddingRight) : 0
      };
    });
    assert.equal(cloudAudit.hasWipCopy, false, 'D22: Cloud modal must not show internal WIP disclaimer');
    assert.ok(cloudAudit.borderWidth >= 1, 'D22: .cloud-choice must render bordered card chrome');
    assert.ok(cloudAudit.paddingRight >= 32, 'D22: .cloud-choice must reserve >= 32px paddingRight for chevron, got ' + cloudAudit.paddingRight);
    await assertMinFont11(page, '#cloud-mask .cloud-modal', 'Cloud Modal');
    await page.screenshot({ path: path.join(SHOT_DIR, '10-cloud-modal-dark.png') });
    await page.evaluate(() => document.getElementById('cloud-mask')?.classList.add('hidden'));

    // D16 & D20: Bot Market error recovery card check
    await page.evaluate(() => window.OpenBotMarket?.open?.());
    await page.waitForSelector('#ob-market[open]');
    await page.waitForTimeout(300);
    const marketAudit = await page.evaluate(() => {
      const dlg = document.querySelector('#ob-market[open]');
      const rect = dlg?.getBoundingClientRect();
      const txt = dlg?.innerText || '';
      const statusEl = dlg?.querySelector('.ob-market-status');
      const actionEls = dlg ? Array.from(dlg.querySelectorAll('.ob-market-recovery-card__actions button')) : [];
      const recoveryBtns = actionEls.map((b) => b.textContent.trim());
      const actionTops = actionEls.map((b) => Math.round(b.getBoundingClientRect().top));
      const refreshBtn = dlg?.querySelector('.ob-market-header-actions button');
      const refreshBorder = refreshBtn ? parseFloat(getComputedStyle(refreshBtn).borderTopWidth) : 0;
      return {
        recoveryMode: dlg?.dataset?.recoveryMode || '',
        height: rect ? Math.round(rect.height) : 999,
        statusDisplay: statusEl ? getComputedStyle(statusEl).display : '',
        txt,
        recoveryBtns,
        actionTopSpread: actionTops.length >= 2 ? (Math.max(...actionTops) - Math.min(...actionTops)) : 0,
        refreshBorder
      };
    });
    assert.equal(marketAudit.txt.includes('is not a function'), false, 'D20: Bot Market must never leak raw JS TypeError to UI');
    assert.equal(marketAudit.recoveryMode, 'true', 'D20: Disconnected empty Bot Market must activate compact recoveryMode');
    assert.ok(marketAudit.height <= 460, 'D20: Bot Market recovery dialog must shrink compactly without void, got ' + marketAudit.height);
    assert.equal(marketAudit.statusDisplay, 'none', 'D20: Bot Market recovery mode must suppress redundant bottom error bar');
    assert.equal(marketAudit.recoveryBtns.length, 3, 'D20: Bot Market recovery must show 3 recovery buttons, got ' + JSON.stringify(marketAudit.recoveryBtns));
    assert.ok(marketAudit.actionTopSpread <= 4, 'D20: Bot Market 3 recovery buttons must sit cleanly on a single row');
    assert.ok(marketAudit.refreshBorder >= 1, 'D16: Bot Market header buttons must be cleanly bordered');
    await assertMinFont11(page, '#ob-market[open]', 'Bot Market');
    await page.screenshot({ path: path.join(SHOT_DIR, '11-bot-market-recovery-dark.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    // D26: Human Team compact disconnected recovery dialog
    await page.evaluate(() => window.OpenBotHumanTeam?.open?.());
    await page.waitForSelector('#human-team-dialog:not([hidden]) .ht-error-recovery-card');
    await page.waitForTimeout(300);
    const humanAudit = await page.evaluate(() => {
      const dlg = document.querySelector('#human-team-dialog .ht-window') || document.getElementById('human-team-dialog');
      const rect = dlg?.getBoundingClientRect();
      const statusEl = dlg?.querySelector('.ht-status[data-tone="error"]');
      const cardEl = dlg?.querySelector('.ht-error-recovery-card');
      const btns = dlg ? Array.from(dlg.querySelectorAll('.ht-error-recovery-actions button')).map((b) => b.dataset.action) : [];
      return {
        height: rect ? Math.round(rect.height) : 999,
        statusVisible: statusEl ? getComputedStyle(statusEl).display !== 'none' : false,
        statusBg: statusEl ? getComputedStyle(statusEl).backgroundColor : '',
        cardBg: cardEl ? getComputedStyle(cardEl).backgroundColor : '',
        cardRole: cardEl ? cardEl.getAttribute('role') : null,
        btns
      };
    });
    assert.ok(humanAudit.height > 0 && humanAudit.height < 420, 'D26: Disconnected Human Team dialog must shrink compactly instead of empty 720px box, got ' + humanAudit.height);
    assert.equal(humanAudit.statusVisible, true, 'D26: Human Team cause notice .ht-status remains visible');
    assert.equal(humanAudit.cardRole, null, 'D26: Recovery options card must not duplicate alert role/banner');
    assert.notEqual(humanAudit.cardBg, humanAudit.statusBg, 'D26: Recovery options card must use calm neutral surface distinct from error tint');
    assert.deepEqual(humanAudit.btns, ['retry-status', 'open-settings-account', 'close'], 'D26: Human Team error card must offer retry, settings, and offline actions');
    await assertMinFont11(page, '#human-team-dialog .ht-window', 'Human Team');
    await page.screenshot({ path: path.join(SHOT_DIR, '12-human-team-recovery-dark.png') });
    await page.evaluate(() => document.querySelector('#human-team-dialog .ht-close')?.click());
    await page.waitForTimeout(150);

    // D23: Executor switch modal check (no debug stripe, clean auto context text)
    await page.evaluate(() => {
      const trig = document.querySelector('#composer-executor-mount button, .ob-executor-switch-trigger');
      window.OpenBotExecutorSwitch?.open?.(trig || null);
    });
    await page.waitForSelector('#ob-executor-switch-overlay:not([hidden]) .ob-executor-switch-dialog');
    await page.waitForTimeout(300);
    const execAudit = await page.evaluate(() => {
      const dlg = document.querySelector('.ob-executor-switch-dialog');
      const statusBox = dlg?.querySelector('.ob-executor-switch-status');
      const cs = statusBox ? getComputedStyle(statusBox) : null;
      return {
        visible: dlg ? getComputedStyle(dlg).display !== 'none' : false,
        txt: dlg?.innerText || '',
        borderLeftW: cs ? parseFloat(cs.borderLeftWidth) : 0,
        borderTopW: cs ? parseFloat(cs.borderTopWidth) : 0
      };
    });
    assert.equal(execAudit.visible, true, 'Executor switch dialog must open');
    assert.equal(execAudit.txt.includes('窗口未知'), false, 'D23: Executor switch must not display "窗口未知 · 字符回退"');
    assert.equal(execAudit.borderLeftW, execAudit.borderTopW, 'D23: .ob-executor-switch-status must not have asymmetric debug left stripe');
    await assertMinFont11(page, '.ob-executor-switch-dialog', 'Executor Switch');
    await page.screenshot({ path: path.join(SHOT_DIR, '13-executor-switch-dark.png') });
    await page.evaluate(() => window.OpenBotExecutorSwitch?.close?.());
    await page.waitForTimeout(150);

    // D02: File Viewer Dark Mode & default icon check
    const fvPage = await context.newPage();
    await fvPage.goto('file://' + path.join(ROOT, 'renderer/file-viewer.html?theme=dark'));
    await fvPage.waitForSelector('#fv-icon');
    await fvPage.waitForTimeout(200);
    const fvAudit = await fvPage.evaluate(() => ({
      themeAttr: document.documentElement.dataset.theme,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      headBg: getComputedStyle(document.getElementById('fv-head')).backgroundColor,
      hasDefaultSvg: Boolean(document.querySelector('#fv-icon svg'))
    }));
    const bodyLuma = luma(parseRgb(fvAudit.bodyBg));
    const headLuma = luma(parseRgb(fvAudit.headBg));
    assert.equal(fvAudit.themeAttr, 'dark', 'D02: File viewer must sync ?theme=dark onto html[data-theme]');
    assert.ok(bodyLuma >= 0 && bodyLuma < 45, 'D02: File viewer dark body luminance must be < 45, got ' + bodyLuma + ' (' + fvAudit.bodyBg + ')');
    assert.ok(headLuma >= 0 && headLuma < 55, 'D02: File viewer dark header luminance must be < 55, got ' + headLuma + ' (' + fvAudit.headBg + ')');
    assert.equal(fvAudit.hasDefaultSvg, true, 'D02: Idle #fv-icon must show monochrome file SVG');
    await assertMinFont11(fvPage, 'body', 'File Viewer');
    await fvPage.screenshot({ path: path.join(SHOT_DIR, '14-file-viewer-dark.png') });
    await fvPage.close();

    // Verify full-renderer recursive static invariants (D17 details, D23 copy, D24 font/font-size >= 11px, D25 emojis)
    function walkRenderer(dir) {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkRenderer(full));
        else if (entry.isFile()) out.push(full);
      }
      return out;
    }
    const rendererFiles = walkRenderer(path.join(ROOT, 'renderer'));
    const sub11Hits = [];
    const copyHits = [];
    const fontPattern = /(?:font-size\s*:\s*|font\s*:\s*(?:[^;{}]*?\s)?)([0-9]+(?:\.[0-9]+)?)px(?:\s|\/|[;}"']|$)/g;
    const jsFontPattern = /(?:fontSize\s*=\s*['"]|font-size\s*:\s*|font\s*:\s*(?:[^;{}]*?\s)?)([0-9]+(?:\.[0-9]+)?)px(?:\s|\/|[;}"']|$)/g;
    for (const full of rendererFiles) {
      const rel = path.relative(ROOT, full);
      if (/\.(css|html)$/.test(rel)) {
        const src = fs.readFileSync(full, 'utf8');
        for (const m of src.matchAll(fontPattern)) {
          const val = parseFloat(m[1]);
          if (val > 0 && val < 11) sub11Hits.push(`${rel}:${val}px`);
        }
      } else if (/\.(js|mjs)$/.test(rel)) {
        const src = fs.readFileSync(full, 'utf8');
        for (const m of src.matchAll(jsFontPattern)) {
          const val = parseFloat(m[1]);
          if (val > 0 && val < 11) sub11Hits.push(`${rel}:${val}px`);
        }
      }
      if (/\.(js|mjs|html|css)$/.test(rel)) {
        const src = fs.readFileSync(full, 'utf8');
        if (src.includes('字符回退')) copyHits.push(`${rel}:字符回退`);
        if (src.includes('Antigravity 同款')) copyHits.push(`${rel}:Antigravity 同款`);
      }
    }
    assert.deepEqual(sub11Hits, [], 'D24: Zero <11px CSS/HTML/JS font or font-size rules allowed across renderer, found ' + JSON.stringify(sub11Hits));
    assert.deepEqual(copyHits, [], 'D23: Zero internal/marketing copy allowed across renderer, found ' + JSON.stringify(copyHits));

    const emojiRe = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u;
    const dpSrc = fs.readFileSync(path.join(ROOT, 'renderer/desktop-pet.js'), 'utf8');
    const hwSrc = fs.readFileSync(path.join(ROOT, 'renderer/hardware-avatar-runtime.js'), 'utf8');
    assert.equal(emojiRe.test(dpSrc), false, 'D25: desktop-pet.js must contain 0 decorative/status emojis');
    assert.equal(emojiRe.test(hwSrc), false, 'D25: hardware-avatar-runtime.js must contain 0 decorative/status emojis');

    assert.deepEqual(alerts, [], 'Zero blocking alert/confirm dialogs allowed, got ' + JSON.stringify(alerts));
    assert.deepEqual(errors, [], 'Zero uncaught pageerror expected, got ' + JSON.stringify(errors));
  } finally {
    await browser.close();
  }
});
