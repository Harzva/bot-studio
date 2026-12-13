'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const CHROME_PATH = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CSS_PATH = path.join(ROOT, 'renderer/openbot-bot-workbench-pane.css');
const JS_PATH = path.join(ROOT, 'renderer/openbot-bot-workbench-pane.js');
const ORIGIN = 'http://127.0.0.1:8731';

let browser;

test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(fs.existsSync(CHROME_PATH) ? { executablePath: CHROME_PATH } : {}),
    args: ['--no-sandbox', '--disable-gpu', '--disable-background-networking']
  });
});

test.after(async () => {
  if (browser) await browser.close();
});

async function openHarnessPage({ theme = 'light', bodyHtml }) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    colorScheme: theme === 'dark' ? 'dark' : 'light'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  await page.route(ORIGIN + '/', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html>
<html data-theme="${theme}">
<head>
  <meta charset="utf-8">
  <style>
    :root {
      --bg: ${theme === 'dark' ? '#1d1d1d' : '#ffffff'};
      --bg-panel: ${theme === 'dark' ? '#2b2b2b' : '#fafafa'};
      --bg-soft: ${theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)'};
      --bg-field: ${theme === 'dark' ? '#242424' : '#ffffff'};
      --bg-hover: ${theme === 'dark' ? '#333333' : 'rgba(15,23,42,0.08)'};
      --border: ${theme === 'dark' ? '#4a4a4a' : '#d4d4d8'};
      --border-soft: ${theme === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.12)'};
      --text: ${theme === 'dark' ? '#f2f2f2' : '#18181b'};
      --text-2: ${theme === 'dark' ? '#c7c7c7' : '#52525b'};
      --text-3: ${theme === 'dark' ? '#a6a6a6' : '#71717a'};
      --accent: ${theme === 'dark' ? '#5b8cff' : '#0b66d6'};
      --accent-soft: ${theme === 'dark' ? 'rgba(91,140,255,0.18)' : 'rgba(11,102,214,0.11)'};
      --focus: ${theme === 'dark' ? '#5b8cff' : '#0b66d6'};
      --mac-control: ${theme === 'dark' ? '#303030' : '#f4f4f5'};
    }
    body { margin: 0; background: var(--bg); color: var(--text); font: 13px system-ui, sans-serif; color-scheme: ${theme}; }
    .btn { font: inherit; padding: 4px 8px; border: 1px solid var(--border-soft); border-radius: 6px; background: var(--mac-control); color: inherit; cursor: pointer; }
    .chat-input-bar { max-width: 720px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .composer { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 8px; border: 1px solid var(--border); border-radius: 12px; background: var(--bg-panel); }
    #chat-input { width: 100%; border: 0; background: transparent; color: inherit; font: inherit; resize: none; outline: none; }
    #bot-workbench-panel { width: 340px; }
  </style>
</head>
<body>${bodyHtml}</body>
</html>`
  }));
  await page.goto(ORIGIN + '/');
  await page.evaluate(() => {
    window.__unhandledRejections = [];
    window.addEventListener('unhandledrejection', e => {
      window.__unhandledRejections.push(String(e.reason && e.reason.message || e.reason));
    });
  });
  await page.addStyleTag({ path: CSS_PATH });
  await page.addScriptTag({ path: JS_PATH });
  return {
    page,
    async verifyAndClose() {
      const rejections = await page.evaluate(() => window.__unhandledRejections.slice());
      assert.deepEqual(pageErrors, [], 'Expected zero pageerror events');
      assert.deepEqual(rejections, [], 'Expected zero unhandledrejection events');
      await context.close();
    }
  };
}

for (const theme of ['light', 'dark']) {
  test(`Right-hand workbench panel (${theme} mode): L1/L2 skills, badges, toggle/detach, pool picker, org isolation, L3 collapsed & staleness guard`, async () => {
    const { page, verifyAndClose } = await openHarnessPage({
      theme,
      bodyHtml: '<section id="bot-workbench-panel"></section>'
    });

    const result = await page.evaluate(async () => {
      const root = document.getElementById('bot-workbench-panel');
      const calls = { list: [], toggle: [], attach: [], detach: [], sync: [] };
      const attachedByBot = {
        'bot-local': ['local-git'],
        'bot-org': []
      };
      const disabledByBot = {
        'bot-local': new Set(),
        'bot-org': new Set()
      };
      let holdBotAResolver = null;

      const buildListing = (botId) => {
        const isLocal = botId === 'bot-local';
        const attached = attachedByBot[botId] || [];
        const disabledSet = disabledByBot[botId] || new Set();
        const enabledRaw = [
          { slug: 'bot-review', name: '代码审查', summary: 'Bot 专属代码审计手艺', sourceKind: 'bot' },
          ...(isLocal ? [{ slug: 'proj-lint', name: '工程检查', summary: '工程绑定规范', sourceKind: 'project' }] : []),
          ...attached.map(slug => ({
            slug,
            name: slug === 'omini' ? 'Omini 协作' : '本机 Git 助手',
            summary: slug === 'omini' ? '跨模型批判与复核' : '本机仓库提交检查',
            sourceKind: 'attached-local',
            attached: true
          }))
        ];
        const enabled = [];
        const disabled = [];
        for (const item of enabledRaw) {
          if (disabledSet.has(item.slug)) disabled.push({ ...item, disabled: true, enabled: false });
          else enabled.push({ ...item, disabled: false, enabled: true });
        }
        const pool = isLocal
          ? [
              { slug: 'omini', name: 'Omini 协作', summary: '跨模型批判与复核', sourceKind: 'pool', attached: attached.includes('omini') },
              { slug: 'local-git', name: '本机 Git 助手', summary: '本机仓库提交检查', sourceKind: 'pool', attached: attached.includes('local-git') },
              { slug: 'figma-ui', name: 'Figma 还原', summary: '读取设计稿并校验组件', sourceKind: 'pool', attached: attached.includes('figma-ui') }
            ]
          : [];
        const agentNative = botId === 'bot-org'
          ? []
          : [
              { slug: 'codex-native-a', name: 'Codex Debug', summary: 'Codex 原生调试', sourceKind: 'agent-native', agentOrigin: 'codex', runtimes: ['codex'], overriddenByBot: false },
              { slug: 'claude-native-b', name: 'Claude Style', summary: 'Claude 原生风格', sourceKind: 'agent-native', agentOrigin: 'claude', runtimes: ['claude'], overriddenByBot: false },
              { slug: 'bot-review', name: '原生审查', summary: '被 Bot 专属覆盖的原生技能', sourceKind: 'agent-native', agentOrigin: 'codex', runtimes: ['codex'], overriddenByBot: true }
            ];
        return {
          ok: true,
          botId,
          isPersonalLocal: isLocal,
          layers: { enabled, pool, agentNative },
          disabled,
          shadowed: []
        };
      };

      const bridge = {
        listBotSkills: async ({ botId }) => {
          calls.list.push(botId);
          if (botId === 'bot-slow') {
            return new Promise(resolve => { holdBotAResolver = resolve; });
          }
          return buildListing(botId);
        },
        toggleBotSkill: async ({ botId, slug, disabled }) => {
          calls.toggle.push({ botId, slug, disabled });
          if (disabled) disabledByBot[botId].add(slug);
          else disabledByBot[botId].delete(slug);
          return buildListing(botId);
        },
        attachBotLocalSkill: async ({ botId, slug }) => {
          calls.attach.push({ botId, slug });
          if (!attachedByBot[botId].includes(slug)) attachedByBot[botId].push(slug);
          disabledByBot[botId].delete(slug);
          return buildListing(botId);
        },
        detachBotLocalSkill: async ({ botId, slug }) => {
          calls.detach.push({ botId, slug });
          attachedByBot[botId] = attachedByBot[botId].filter(s => s !== slug);
          return buildListing(botId);
        },
        syncCanonicalSkills: async (req) => {
          calls.sync.push(req);
          return { ok: false, code: 'SKILL_SYNC_CONFLICT', conflicts: ['a.md'] };
        }
      };

      let manageClicked = 0;
      const pane = window.OpenBotBotWorkbenchPane.mount({
        root,
        bridge,
        tr: (zh) => zh,
        openSkills: () => { manageClicked++; }
      });

      const localBot = { id: 'bot-local', executionLocation: 'local', skills: [] };
      const slowBot = { id: 'bot-slow', executionLocation: 'local', skills: [] };
      const orgBot = { id: 'bot-org', executionLocation: 'local', workspaceInstanceId: 'inst-1', skills: [] };

      pane.render(localBot, true);
      await new Promise(r => setTimeout(r, 30));
      const callsAfterFirstRender = calls.list.length;

      // Repeated streaming ticks must NOT re-call listBotSkills
      pane.render(localBot, true);
      pane.render(localBot, true);
      await new Promise(r => setTimeout(r, 20));
      const callsAfterTicks = calls.list.length;

      const enabledItemsText = [...root.querySelectorAll('[data-skill-slug]')].map(el => el.textContent);
      const nativeDetails = root.querySelector('.bot-workbench-skill-native-details');
      const nativeOpenInitially = nativeDetails.open;
      nativeDetails.open = true;
      const nativeItemsText = [...root.querySelectorAll('[data-native-skill-slug]')].map(el => el.textContent);

      // Toggle off bot-review
      const reviewSwitch = root.querySelector('[data-skill-slug="bot-review"] input[role="switch"]');
      reviewSwitch.click();
      await new Promise(r => setTimeout(r, 25));
      const reviewStillVisibleDisabled = root.querySelector('[data-skill-slug="bot-review"]').classList.contains('is-disabled');
      const reviewSwitchCheckedAfterOff = root.querySelector('[data-skill-slug="bot-review"] input[role="switch"]').checked;

      // Toggle back on
      root.querySelector('[data-skill-slug="bot-review"] input[role="switch"]').click();
      await new Promise(r => setTimeout(r, 25));
      const reviewSwitchCheckedAfterOn = root.querySelector('[data-skill-slug="bot-review"] input[role="switch"]').checked;

      // Detach local-git
      root.querySelector('[data-skill-slug="local-git"] .bot-workbench-skill-detach').click();
      await new Promise(r => setTimeout(r, 25));
      const hasLocalGitAfterDetach = !!root.querySelector('[data-skill-slug="local-git"]');

      // Open inline pool picker, search "omi", attach omini
      root.querySelector('#workbench-add-local-skill').click();
      const searchEl = root.querySelector('#workbench-skill-pool-search');
      searchEl.value = 'omi';
      searchEl.dispatchEvent(new Event('input', { bubbles: true }));
      const poolVisibleSlugs = [...root.querySelectorAll('[data-pool-skill-slug]')].map(el => el.dataset.poolSkillSlug);
      root.querySelector('[data-pool-skill-slug="omini"] .bot-workbench-skill-pool-add').click();
      await new Promise(r => setTimeout(r, 25));
      const hasOminiInEnabled = !!root.querySelector('[data-skill-slug="omini"]');

      // Preserved manage-skills & sync-cli-skills inside 更多工具
      root.querySelector('#workbench-manage-skills').click();
      const moreTools = root.querySelector('.bot-workbench-skills-more');
      const moreToolsInitiallyClosed = !moreTools.open;
      moreTools.open = true;
      root.querySelector('#workbench-sync-cli-skills').click();
      await new Promise(r => setTimeout(r, 25));
      const forceBtnVisibleOnConflict = !root.querySelector('#workbench-sync-cli-skills-force').hidden;

      // Staleness guard: start slow bot-slow, switch to bot-org, resolve slow response late
      pane.render(slowBot, true);
      await new Promise(r => setTimeout(r, 10));
      pane.render(orgBot, true);
      await new Promise(r => setTimeout(r, 25));
      holdBotAResolver(buildListing('bot-slow'));
      await new Promise(r => setTimeout(r, 25));
      const orgAddBtnHidden = root.querySelector('#workbench-add-local-skill').hidden;
      const orgEnabledHasSlowSkill = !!root.querySelector('[data-skill-slug="proj-lint"]');

      // Legacy fallback without bridge.listBotSkills
      pane.destroy();
      const legacyRoot = document.createElement('div');
      document.body.appendChild(legacyRoot);
      const legacyPane = window.OpenBotBotWorkbenchPane.mount({ root: legacyRoot, bridge: {}, tr: (zh) => zh });
      legacyPane.render({ id: 'legacy-bot', executionLocation: 'local', skills: [{ id: 's1', name: 'Legacy Card' }] }, true);
      const legacyText = legacyRoot.textContent;
      legacyPane.destroy();
      legacyRoot.remove();

      return {
        callsAfterFirstRender,
        callsAfterTicks,
        enabledItemsText,
        nativeOpenInitially,
        nativeItemsText,
        reviewStillVisibleDisabled,
        reviewSwitchCheckedAfterOff,
        reviewSwitchCheckedAfterOn,
        hasLocalGitAfterDetach,
        poolVisibleSlugs,
        hasOminiInEnabled,
        manageClicked,
        moreToolsInitiallyClosed,
        forceBtnVisibleOnConflict,
        orgAddBtnHidden,
        orgEnabledHasSlowSkill,
        legacyText,
        calls
      };
    });

    assert.equal(result.callsAfterFirstRender, 1);
    assert.equal(result.callsAfterTicks, 1, 'Streaming ticks must not re-call listBotSkills');
    assert.ok(result.enabledItemsText.some(t => t.includes('Bot 专属')));
    assert.ok(result.enabledItemsText.some(t => t.includes('工程')));
    assert.ok(result.enabledItemsText.some(t => t.includes('已绑定本机')));
    assert.equal(result.nativeOpenInitially, false, 'L3 native skills details must start collapsed');
    assert.ok(result.nativeItemsText.some(t => t.includes('Codex 原生')));
    assert.ok(result.nativeItemsText.some(t => t.includes('Claude 原生')));
    assert.ok(result.nativeItemsText.some(t => t.includes('已由 Bot 专属覆盖')));
    assert.equal(result.reviewStillVisibleDisabled, true);
    assert.equal(result.reviewSwitchCheckedAfterOff, false);
    assert.equal(result.reviewSwitchCheckedAfterOn, true);
    assert.equal(result.hasLocalGitAfterDetach, false);
    assert.deepEqual(result.poolVisibleSlugs, ['omini']);
    assert.equal(result.hasOminiInEnabled, true);
    assert.equal(result.manageClicked, 1);
    assert.equal(result.moreToolsInitiallyClosed, true);
    assert.equal(result.forceBtnVisibleOnConflict, true);
    assert.equal(result.orgAddBtnHidden, true, 'Non-personal-local Bot must not see + Add from local');
    assert.equal(result.orgEnabledHasSlowSkill, false, 'Stale listBotSkills response must be discarded');
    assert.ok(result.legacyText.includes('Legacy Card'));

    await verifyAndClose();
  });

  test(`OpenBotSlashSkills (${theme} mode): start/middle/end /, URL/path/code exclusions, keyboard nav, + quick-bind & capsules`, async () => {
    const { page, verifyAndClose } = await openHarnessPage({
      theme,
      bodyHtml: `
        <div class="chat-input-bar">
          <div class="composer">
            <textarea id="chat-input" rows="2"></textarea>
            <button type="button" id="btn-send">发送</button>
          </div>
        </div>
        <section id="bot-workbench-panel"></section>
      `
    });

    await page.evaluate(() => {
      const attached = [];
      const makeListing = (botId) => {
        const isLocal = botId === 'bot-personal';
        return {
          ok: true,
          botId,
          isPersonalLocal: isLocal,
          layers: {
            enabled: [
              { slug: 'bot-note', name: '会议纪要', summary: '整理纪要', sourceKind: 'bot' },
              ...attached.map(slug => ({ slug, name: 'Omini 协同', summary: '多模型协作', sourceKind: 'attached-local', attached: true }))
            ],
            pool: isLocal ? [
              { slug: 'omini', name: 'Omini 协同', summary: '多模型协作', sourceKind: 'pool', attached: attached.includes('omini') },
              { slug: 'video-cut', name: '视频精剪', summary: 'ffmpeg 剪辑', sourceKind: 'pool', attached: attached.includes('video-cut') }
            ] : [],
            agentNative: []
          },
          disabled: [],
          shadowed: []
        };
      };
      let currentBot = { id: 'bot-personal', executionLocation: 'local', skills: [] };
      const bridge = {
        listBotSkills: async ({ botId }) => makeListing(botId),
        attachBotLocalSkill: async ({ botId, slug }) => {
          if (!attached.includes(slug)) attached.push(slug);
          return makeListing(botId);
        }
      };
      window.__testHooks = {
        bridge,
        attached,
        submitCount: 0,
        setBot: (bot) => { currentBot = bot; pane.render(bot, true); ctrl.refreshSkills(); }
      };
      const pane = window.OpenBotBotWorkbenchPane.mount({
        root: document.getElementById('bot-workbench-panel'),
        bridge,
        tr: (zh) => zh
      });
      pane.render(currentBot, true);

      const input = document.getElementById('chat-input');
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          window.__testHooks.submitCount++;
        }
      });

      const ctrl = window.OpenBotSlashSkills.attachComposer({
        input,
        bridge,
        tr: (zh) => zh,
        getActiveBot: () => currentBot
      });
      window.__ctrl = ctrl;
    });

    const input = page.locator('#chat-input');
    const popover = page.locator('#ob-slash-popover');

    // 1. Trigger at START of input + verify light/dark computed styling
    await input.click();
    await input.fill('/omi');
    await popover.waitFor({ state: 'visible' });
    const popoverStyle = await popover.evaluate(el => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, color: cs.color, border: cs.borderTopWidth };
    });
    assert.notEqual(popoverStyle.bg, 'rgba(0, 0, 0, 0)');
    assert.equal(popoverStyle.border, '1px');

    // Verify all 3 group labels exist when typing "/"
    await input.fill('/');
    const groupLabels = await popover.locator('.ob-slash-group-label').allTextContents();
    assert.equal(groupLabels.length, 3);
    assert.ok(groupLabels[0].includes('本 Bot 手艺'));
    assert.ok(groupLabels[1].includes('本机技能库'));
    assert.ok(groupLabels[2].includes('快捷指令'));

    // 2. Exclusions: URLs, host file paths, fenced code blocks, inline backticks
    for (const ignored of [
      '访问 https://example.com/omini',
      'http://localhost:3000/a2ui',
      '查看 /Users/mac/Desktop',
      '打开 /Volumes/SanDisk/OpenBot',
      '```\n/omini\n',
      '`/omini'
    ]) {
      await input.fill(ignored);
      await page.waitForTimeout(20);
      assert.equal(await popover.isVisible(), false, `Must ignore slash in: ${ignored}`);
    }

    // 3. Trigger at END of input: "用派Agent去做个任务 /omini" -> Enter selects capsule & strips /omini
    await input.fill('用派Agent去做个任务 /omini');
    await popover.waitFor({ state: 'visible' });
    const endItems = await popover.locator('.ob-slash-option').allTextContents();
    assert.ok(endItems.some(t => t.includes('/omini')));
    await input.press('Enter');
    assert.equal(await popover.isVisible(), false);
    assert.equal(await input.inputValue(), '用派Agent去做个任务');
    const submitAfterSlashEnter = await page.evaluate(() => window.__testHooks.submitCount);
    assert.equal(submitAfterSlashEnter, 0, 'Enter confirming slash popover must not submit form');
    const capsuleTexts = await page.locator('#ob-skill-capsules .ob-skill-capsule').allTextContents();
    assert.ok(capsuleTexts.some(t => t.includes('✦ /omini')));

    // Remove capsule via × button
    await page.locator('#ob-skill-capsules .ob-skill-capsule-remove').first().click();
    assert.equal(await page.locator('#ob-skill-capsules').isVisible(), false);

    // 4. Trigger in MIDDLE + keyboard ArrowDown/ArrowUp/Tab + Escape
    await input.fill('请用 /video 帮我剪辑');
    await input.evaluate(el => el.setSelectionRange(9, 9));
    await input.dispatchEvent('keyup', { key: 'o' });
    await popover.waitFor({ state: 'visible' });
    await input.press('Escape');
    assert.equal(await popover.isVisible(), false);
    assert.equal(await input.inputValue(), '请用 /video 帮我剪辑');

    // CJK-adjacent trigger without leading space ("做任务/omini")
    await input.fill('做任务/omi');
    await popover.waitFor({ state: 'visible' });
    assert.equal(await popover.locator('[data-slash-slug="omini"]').count(), 1);
    await input.press('Escape');

    // Re-open at end, navigate with ArrowDown + ArrowUp, confirm with Tab
    await input.fill('请帮我处理 /');
    await popover.waitFor({ state: 'visible' });
    await input.press('ArrowDown');
    const secondSelected = await popover.locator('[role="row"]').nth(1).getAttribute('aria-selected');
    assert.equal(secondSelected, 'true');
    await input.press('ArrowUp');
    const firstSelected = await popover.locator('[role="row"]').nth(0).getAttribute('aria-selected');
    assert.equal(firstSelected, 'true');
    await input.press('Tab');
    assert.equal(await input.inputValue(), '请帮我处理');

    // 5. + Quick-bind in Group 2 promotes to Group 1 AND syncs right-hand panel
    await input.fill('/omini');
    await popover.waitFor({ state: 'visible' });
    const bindSkill=popover.locator('[data-slash-group="pool"][data-slash-slug="omini"] .ob-slash-option-bind');
    assert.equal(await popover.getAttribute('role'),'grid');
    assert.equal(await input.getAttribute('aria-controls'),'ob-slash-popover');
    assert.equal(await input.getAttribute('aria-expanded'),null);
    await input.press('Alt+ArrowRight');
    assert.ok(await bindSkill.evaluate(el=>el===document.activeElement));
    await page.keyboard.press('Escape');
    assert.ok(await input.evaluate(el=>el===document.activeElement));
    assert.equal(await page.evaluate(()=>window.__testHooks.attached.includes('omini')),false);
    await bindSkill.click();
    await page.waitForTimeout(30);
    assert.equal(await popover.locator('[data-slash-group="enabled"][data-slash-slug="omini"]').count(), 1);
    assert.equal(await popover.locator('[data-slash-group="pool"][data-slash-slug="omini"]').count(), 0);
    assert.equal(await page.locator('#bot-workbench-panel [data-skill-slug="omini"]').count(), 1);

    // 6. Group 3 quick command /a2ui replaces token cleanly without capsule
    await input.fill('/a2');
    await popover.waitFor({ state: 'visible' });
    await input.press('Enter');
    assert.equal((await input.inputValue()).trim(), '/a2ui');

    // 7. consumeExplicitSkills merges capsule + trailing /slug and clears capsules
    const consumed = await page.evaluate(() => window.OpenBotSlashSkills.consumeExplicitSkills('bot-personal', '做个任务 /video-cut'));
    assert.deepEqual(consumed, ['bot-note', 'video-cut']);

    // Holding the API response must not resurrect a dismissed grid, apply
    // twice when a row is rebuilt or replace the draft after a Bot switch.
    await input.fill('/video-cut');
    const feedback=page.locator('.ob-slash-feedback');
    const video=popover.locator('[data-slash-slug="video-cut"] .ob-slash-option-bind');
    await page.evaluate(()=>{
      const bridge=window.__testHooks.bridge;
      const original=bridge.attachBotLocalSkill;
      window.__attachCalls=0;
      bridge.attachBotLocalSkill=args=>{
        window.__attachCalls++;
        if(window.__attachCalls===1)return Promise.resolve({ok:false,message:'需要重新选择技能'});
        return new Promise(resolve=>{window.__done=()=>resolve(original(args));});
      };
    });
    await video.click();
    assert.equal(await feedback.innerText(),'需要重新选择技能');
    assert.equal(await video.isEnabled(),true);
    await video.click();
    await input.fill('/video-cu');
    assert.equal(await video.getAttribute('aria-busy'),'true');
    assert.equal(await video.isDisabled(),true);
    await input.press('Escape');
    await page.evaluate(()=>window.__done());
    await page.waitForFunction(()=>window.__testHooks.attached.includes('video-cut'));
    assert.equal(await popover.isHidden(),true);
    assert.equal(await feedback.textContent(),'');
    assert.equal(await input.inputValue(),'/video-cu');
    assert.equal(await page.evaluate(()=>window.__attachCalls),2);
    await input.fill('/video-cut');
    await popover.locator('[data-slash-group="enabled"][data-slash-slug="video-cut"]').waitFor();
    assert.equal(await video.count(),0);

    // 8. Non-personal-local Bot must NOT show Group 2 pool
    await page.evaluate(() => window.__testHooks.setBot({ id: 'bot-node', executionLocation: 'node', skills: [] }));
    await input.fill('/');
    await popover.waitFor({ state: 'visible' });
    assert.equal(await popover.locator('[data-slash-group="pool"]').count(), 0);

    // 9. Pre-cache consumeExplicitSkills with non-empty bot.skills must NOT drop /omini before listBotSkills resolves
    const preCacheResult = await page.evaluate(() => {
      window.__testHooks.setBot({ id: 'bot-precache', executionLocation: 'local', skills: [{ id: 'priv-a', slug: 'priv-a', name: 'Priv A' }] });
      return window.OpenBotSlashSkills.consumeExplicitSkills('bot-precache', 'run /omini');
    });
    assert.deepEqual(preCacheResult, ['omini']);

    // 10. refreshSkills() updates capsule visibility on same Bot when active view toggles
    const sameBotVisibility = await page.evaluate(() => {
      let activeFlag = true;
      const botA = { id: 'bot-vis', executionLocation: 'local', skills: [{ id: 's1', slug: 's1', name: 'S1' }] };
      const inp = document.getElementById('chat-input');
      const c = window.OpenBotSlashSkills.attachComposer({
        input: inp,
        bridge: {},
        tr: (zh) => zh,
        getActiveBot: () => botA,
        isActive: () => activeFlag
      });
      inp.value = '/s1';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const visibleWhenActive = !document.getElementById('ob-skill-capsules').hidden;
      activeFlag = false;
      c.refreshSkills(false);
      const hiddenWhenInactive = document.getElementById('ob-skill-capsules').hidden;
      activeFlag = true;
      c.refreshSkills(false);
      const restoredWhenActive = !document.getElementById('ob-skill-capsules').hidden;
      return { visibleWhenActive, hiddenWhenInactive, restoredWhenActive };
    });
    assert.deepEqual(sameBotVisibility, { visibleWhenActive: true, hiddenWhenInactive: true, restoredWhenActive: true });

    await verifyAndClose();
  });

  test(`OpenBotSlashSkills.renderSkillReceipt (${theme} mode): explicit/auto pills & capability advisory actions`, async () => {
    const { page, verifyAndClose } = await openHarnessPage({
      theme,
      bodyHtml: '<div class="msg bot"><div class="msg-body" id="body"><p>以下是纯文字建议。</p></div></div>'
    });

    const res = await page.evaluate(() => {
      window.__delegatedTo = null;
      const bodyEl = document.getElementById('body');
      const ok = window.OpenBotSlashSkills.renderSkillReceipt(
        bodyEl,
        {
          skillReceipts: [
            { slug: 'omini', name: 'Omini', mode: 'explicit', sourceKind: 'attached-local', delivery: 'codex-native', label: '已显式加载 /omini' },
            { slug: 'bot-note', name: '会议纪要', mode: 'auto', sourceKind: 'bot', delivery: 'prompt' }
          ],
          skillCapabilityAdvisories: [
            { slug: 'omini', name: 'Omini', reason: 'requires_local_cli', suggestedBotId: 'codex-1' }
          ]
        },
        {
          tr: (zh) => zh,
          onDelegateBot: (advisory) => { window.__delegatedTo = advisory.suggestedBotId; }
        }
      );
      const pills = [...bodyEl.querySelectorAll('.ob-skill-receipt-pill')].map(n => n.textContent);
      const isAtTop = bodyEl.firstElementChild.classList.contains('ob-skill-receipt-wrap');
      const advisoryText = bodyEl.querySelector('.ob-skill-advisory-text').textContent;
      bodyEl.querySelector('[data-skill-advisory-action="delegate-local"]').click();
      bodyEl.querySelector('[data-skill-advisory-action="continue-text"]').click();
      const advisoryHiddenAfterContinue = bodyEl.querySelector('.ob-skill-advisory').hidden;
      return { ok, pills, isAtTop, advisoryText, delegatedTo: window.__delegatedTo, advisoryHiddenAfterContinue };
    });

    assert.equal(res.ok, true);
    assert.equal(res.isAtTop, true);
    assert.equal(res.pills[0], '✦ 已显式加载 /omini（本机技能 · Codex 原生注入）');
    assert.ok(res.pills[1].includes('✦ 自动触发：会议纪要（Bot 专属）'));
    assert.ok(res.advisoryText.includes('/omini'));
    assert.equal(res.delegatedTo, 'codex-1');
    assert.equal(res.advisoryHiddenAfterContinue, true);

    await verifyAndClose();
  });
}

for (const theme of ['light', 'dark']) {
  test(`Full renderer/index.html E2E (${theme} mode): /omini capsule -> bridge.chat explicitSkills -> onDone receipts & capability advisory delegation`, async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      colorScheme: theme === 'dark' ? 'dark' : 'light'
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(String(err)));

    await page.addInitScript(({ theme }) => {
      window.__unhandledRejections = [];
      window.addEventListener('unhandledrejection', e => {
        window.__unhandledRejections.push(String(e.reason && e.reason.message || e.reason));
      });
      const noop = () => {};
      const state = {
        version: 4,
        activeId: 'bot_chat',
        primaryBotId: 'bot_chat',
        view: 'chat',
        botMode: 'all',
        showProgress: false,
        showToolDetails: false,
        bots: [
          {
            id: 'bot_chat',
            name: '纯对话 Bot',
            avatar: 'peek',
            color: '#2878f2',
            model: 'deepseek-chat',
            persona: '纯对话分析助手',
            temperature: 0.7,
            toolsEnabled: false,
            executionLocation: 'local',
            messages: [],
            files: [],
            skills: [],
            channels: {},
            memory: { profile: '', journal: [] }
          },
          {
            id: 'bot_space_codex',
            name: 'Space Scoped Codex Bot',
            avatar: 'orbit',
            color: '#6366f1',
            model: 'gpt-5.3-codex',
            persona: '空间专属',
            temperature: 0.3,
            toolsEnabled: false,
            executionLocation: 'local',
            spaceId: 'sp1',
            agent: { id: 'codex', name: 'Codex', transport: 'appserver', acpSupported: false },
            messages: [],
            files: [],
            skills: [],
            channels: {},
            memory: { profile: '', journal: [] }
          },
          {
            id: 'bot_codex',
            name: 'Codex 本地执行 Bot',
            avatar: 'orbit',
            color: '#10b981',
            model: 'gpt-5.3-codex',
            persona: '本地命令执行助手',
            temperature: 0.3,
            toolsEnabled: false,
            executionLocation: 'local',
            agent: { id: 'codex', name: 'Codex', transport: 'appserver', acpSupported: false },
            messages: [],
            files: [],
            skills: [{ id: 'omini', slug: 'omini', name: 'Omini 协同' }],
            channels: {},
            memory: { profile: '', journal: [] }
          }
        ],
        shared: { files: [], skills: [] }
      };
      const config = {
        hasKey: true,
        apiKeyMasked: 'sk-***',
        baseUrl: 'https://fixture.invalid/v1',
        source: 'fixture',
        profiles: [],
        activeProfileId: ''
      };
      const appearance = {
        theme,
        language: 'zh-CN',
        activeLanguage: 'zh-CN',
        effectiveLanguage: 'zh-CN',
        chatFont: 'system',
        chatFontSize: 14
      };
      let onDoneCb = null;
      window.__e2e = {
        chats: [],
        emitDone: (payload) => { if (onDoneCb) onDoneCb(payload); }
      };
      window.grokbot = {
        isDesktop: true,
        getAppearance: async () => ({ ...appearance }),
        setAppearance: async (t) => ({ ok: true, ...Object.assign(appearance, { theme: t }) }),
        loadState: async () => state,
        saveState: async (next) => { Object.assign(state, next); return { ok: true }; },
        getConfig: async () => config,
        setConfig: async (next) => { Object.assign(config, next); return config; },
        channelStatus: async () => ({}),
        listTasks: async () => ({ ok: true, tasks: [] }),
        listBotShortcuts: async ({ botId }) => ({ ok: true, botId, revision: 0, items: [] }),
        listAgents: async () => ({ ok: true, agents: [{ id: 'codex', name: 'Codex', installed: true, transports: { cli: true, acp: false } }] }),
        listBotSkills: async ({ botId }) => ({
          ok: true,
          botId,
          isPersonalLocal: true,
          layers: {
            enabled: botId === 'bot_codex'
              ? [{ slug: 'omini', name: 'Omini 协同', summary: '多模型复核', sourceKind: 'bot' }]
              : [],
            pool: [
              { slug: 'omini', name: 'Omini 协同', summary: '跨模型复核与审计', sourceKind: 'pool', requiresLocalCli: true, attached: false }
            ],
            agentNative: [
              { slug: 'codex-native-helper', name: 'Codex Helper', summary: '原生助手', sourceKind: 'agent-native', agentOrigin: 'codex', runtimes: ['codex'] }
            ]
          },
          disabled: [],
          shadowed: []
        }),
        attachBotLocalSkill: async ({ botId }) => ({ ok: true, botId }),
        detachBotLocalSkill: async ({ botId }) => ({ ok: true, botId }),
        toggleBotSkill: async ({ botId }) => ({ ok: true, botId }),
        nodeGet: async () => ({}),
        vaultInfo: async () => ({ ok: true, dir: '/fixture/shared', files: [] }),
        chat: async (req) => {
          window.__e2e.chats.push(req);
          return { ok: true };
        },
        onToolApproval: noop,
        onToolEvent: noop,
        onAguiEvent: noop,
        onStateChanged: noop,
        onConfigChanged: noop,
        onDelta: noop,
        onDone: (cb) => { onDoneCb = cb; },
        onError: noop,
        onStatus: noop,
        onChannelStatus: noop,
        onChannelMessage: noop,
        onTaskUpdate: noop
      };
    }, { theme });

    await page.goto('file://' + path.join(ROOT, 'renderer/index.html'));
    await page.waitForSelector('#chat-input');
    await page.waitForFunction(() => Boolean(window.OpenBotSlashSkills));

    const input = page.locator('#chat-input');
    await input.click();
    await input.fill('用派Agent去做个任务 /omini');
    const popover = page.locator('#ob-slash-popover');
    await popover.waitFor({ state: 'visible' });

    // Confirm /omini capsule with Enter, verify per-Bot capsule isolation across sidebar switch, then restore & send
    await input.press('Enter');
    await page.locator('#ob-skill-capsules .ob-skill-capsule').waitFor({ state: 'visible' });
    assert.equal(await input.inputValue(), '用派Agent去做个任务');

    await page.locator('#bot-list .bot-item[data-id="bot_codex"] .bot-select').click();
    await page.waitForFunction(() => (document.querySelector('.hd-name')?.textContent || '').includes('Codex 本地执行 Bot'));
    assert.equal(await page.locator('#ob-skill-capsules').isVisible(), false, 'Capsules from Bot A must hide when switching via sidebar to Bot B');

    await page.locator('#bot-list .bot-item[data-id="bot_chat"] .bot-select').click();
    await page.waitForFunction(() => (document.querySelector('.hd-name')?.textContent || '').includes('纯对话 Bot'));
    await page.locator('#ob-skill-capsules .ob-skill-capsule').waitFor({ state: 'visible' });
    assert.equal(await input.inputValue(), '用派Agent去做个任务');

    await input.press('Enter');

    await page.waitForFunction(() => window.__e2e.chats.length === 1);
    const chatPayload = await page.evaluate(() => window.__e2e.chats[0]);
    assert.equal(chatPayload.botId, 'bot_chat');
    assert.deepEqual(chatPayload.explicitSkills, ['omini']);

    // Emit llm:done with skillReceipts & skillCapabilityAdvisories
    await page.evaluate((streamId) => {
      window.__e2e.emitDone({
        streamId,
        botId: 'bot_chat',
        messageId: 'msg_done_1',
        text: '由于当前 Bot 无本机命令工具，先为你梳理文字方案。',
        settledOutcome: 'completed',
        skillReceipts: [
          { slug: 'omini', name: 'Omini 协同', mode: 'explicit', sourceKind: 'pool', delivery: 'advisory', label: '已显式加载 /omini' }
        ],
        skillCapabilityAdvisories: [
          { slug: 'omini', name: 'Omini 协同', reason: 'requires_local_cli', suggestedBotId: 'bot_codex' }
        ]
      });
    }, chatPayload.streamId);

    const botBubble = page.locator('#messages .msg.bot').last();
    await botBubble.locator('.ob-skill-receipt-pill').waitFor({ state: 'visible' });
    const pillText = await botBubble.locator('.ob-skill-receipt-pill').textContent();
    assert.ok(pillText.includes('✦ 已显式加载 /omini'));
    assert.ok(await botBubble.locator('.ob-skill-advisory').isVisible());

    // Action 1: Continue as text guidance hides advisory cleanly
    await botBubble.locator('[data-skill-advisory-action="continue-text"]').click();
    assert.equal(await botBubble.locator('.ob-skill-advisory').isVisible(), false);

    // Emit a second turn with advisory to test Action 2: Delegate to local executable Bot
    await input.fill('继续分析 /omini');
    await input.press('Enter');
    await input.press('Enter');
    await page.waitForFunction(() => window.__e2e.chats.length === 2);
    const secondPayload = await page.evaluate(() => window.__e2e.chats[1]);
    await page.evaluate((streamId) => {
      window.__e2e.emitDone({
        streamId,
        botId: 'bot_chat',
        messageId: 'msg_done_2',
        text: '已提供文字参考。',
        settledOutcome: 'completed',
        skillReceipts: [{ slug: 'omini', name: 'Omini 协同', mode: 'explicit', sourceKind: 'pool', delivery: 'advisory' }],
        skillCapabilityAdvisories: [{ slug: 'omini', name: 'Omini 协同', reason: 'requires_local_cli' }]
      });
    }, secondPayload.streamId);

    const secondBubble = page.locator('#messages .msg.bot').last();
    await secondBubble.locator('[data-skill-advisory-action="delegate-local"]').click();

    // Verify switched to bot_codex and composer prefilled with /omini prompt
    await page.waitForFunction(() => {
      const inp = document.getElementById('chat-input');
      const title = document.querySelector('.hd-name')?.textContent || '';
      return title.includes('Codex 本地执行 Bot') && inp && inp.value.includes('/omini');
    });

    // Send delegated turn on bot_codex and verify codex-native receipt renders on assistant bubble
    await input.press('Enter');
    await page.waitForFunction(() => window.__e2e.chats.length === 3);
    const codexPayload = await page.evaluate(() => window.__e2e.chats[2]);
    assert.equal(codexPayload.botId, 'bot_codex');
    assert.deepEqual(codexPayload.explicitSkills, ['omini']);
    await page.evaluate((streamId) => {
      window.__e2e.emitDone({
        streamId,
        botId: 'bot_codex',
        messageId: 'msg_codex_done',
        text: 'Codex 已通过原生技能注入执行完毕。',
        settledOutcome: 'completed',
        skillReceipts: [{ slug: 'omini', name: 'Omini 协同', mode: 'explicit', sourceKind: 'attached-local', delivery: 'codex-native' }]
      });
    }, codexPayload.streamId);
    const codexPillText = await page.locator('#messages .msg.bot').last().locator('.ob-skill-receipt-pill').textContent();
    assert.equal(codexPillText, '✦ 已显式加载 /omini（本机技能 · Codex 原生注入）');

    const rejections = await page.evaluate(() => window.__unhandledRejections.slice());
    assert.deepEqual(pageErrors, [], 'Expected zero pageerror events in real index.html');
    assert.deepEqual(rejections, [], 'Expected zero unhandledrejection events in real index.html');
    await context.close();
  });
}
