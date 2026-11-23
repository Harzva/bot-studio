#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { waitForPagePredicate, settleFrames, setAppTheme, until } = require('./dual-perspective/harness');
const {
  makeBot,
  seedStoreAndConfig,
  seedCodexHome,
  createGitWorktreeRepo,
  seedUnifiedWorkspace,
} = require('./dual-perspective/fixtures');
const {
  SELECTORS,
  readPerspectiveState,
  locatePerspectiveToggle,
  switchPerspectiveViaUI,
  pressPerspectiveShortcut,
  locateSessionEmptyState,
} = require('./dual-perspective/selectors');
const {
  selectBot,
  ensureSessionMode,
  ensureBotMode,
  openSessionThread,
  openNativeCodexThread,
  ensureRightPaneOpen,
  sendBotMessageAndWaitIdle,
  sendSessionMessage,
  waitForThreadRunSettled,
  withCaseEnvironment,
  runSpecCli,
  workspaceState,
  workspaceDetail,
} = require('./dual-perspective/runner-utils');

const ROOT = path.resolve(__dirname, '..');

async function seedBasicPerspectiveFixture(ctx, serverInfo, {
  bots = null,
  withThreads = true,
  threads = null,
  withNative = false,
  withRepo = false,
  extraPrefs = {},
  extraStoreState = {},
} = {}) {
  const botList = bots || [
    makeBot('bot-a', '工程负责人 A', { harness: 'dsh', toolsEnabled: false }),
    makeBot('bot-b', '协作 BOT B', { avatar: 'sprout', color: '#99cd45', harness: 'dsh', toolsEnabled: false }),
  ];
  seedStoreAndConfig(ctx.profile, {
    bots: botList,
    activeId: botList[0].id,
    baseUrl: serverInfo ? serverInfo.baseUrl : 'http://127.0.0.1:9/v1',
    extraState: extraStoreState,
  });

  let repo = null;
  if (withRepo) {
    repo = createGitWorktreeRepo(ctx.worktreesDir, {
      name: 'perspectives-repo',
      initialFiles: { 'README.md': 'Perspectives fixture\n', 'src/app.js': 'console.log("hi");\n' },
    });
  }

  let codexInfo = null;
  if (withNative) {
    codexInfo = seedCodexHome(ctx.codexHome, {
      projects: [{ id: 'native-proj-1', name: '原生工程', rootPath: repo ? repo.worktreeDir : ctx.worktreesDir }],
      threads: [{ id: 'native-s1', projectId: 'native-proj-1', title: '原生只读会话', cwd: repo ? repo.worktreeDir : ctx.worktreesDir }],
      items: [
        { threadId: 'native-s1', itemId: 'u1', ordinal: 1, itemType: 'userMessage', itemJson: { type: 'userMessage', content: [{ type: 'text', text: '原生问题记录' }] } },
        { threadId: 'native-s1', itemId: 'a1', ordinal: 2, itemType: 'agentMessage', itemJson: { type: 'agentMessage', text: '原生回复记录' } },
      ],
    });
  }

  const ws = await seedUnifiedWorkspace(ctx.profile, {
    bots: botList,
    projects: withThreads ? [{ key: 'proj1', name: '双视角工程甲', ownerBotId: botList[0].id }] : [],
    roots: repo ? [{ key: 'root1', dir: repo.worktreeDir, projectKey: 'proj1', ownerBotId: botList[0].id }] : [],
    tasks: withThreads ? [{ key: 'task1', ownerBotId: botList[0].id, goal: '工程任务一', projectKey: 'proj1' }] : [],
    threads: withThreads ? (threads || [
      { id: 'session-s1', title: 'Session S1', botId: botList[0].id, taskKey: 'task1', projectKey: 'proj1' },
      { id: 'session-s2', title: 'Session S2', botId: botList[1].id, projectKey: 'proj1' },
    ]) : [],
    preferences: {
      codexHistoryEnabled: Boolean(withNative),
      agentHistoryEnabled: false,
      experimentalMainPerspective: 'bots',
      ...extraPrefs,
    },
  });

  return { bots: botList, repo, codexInfo, ws };
}

const cases = [
  // ======================== E1 Tier 1 (6) ========================
  {
    id: 'E1-T1-01',
    tier: 1,
    area: 'E1',
    title: 'Default startup perspective is bots without level-1 files',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T1-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const state = await readPerspectiveState(page);
      assert.equal(state.ouwView, 'bots');
      assert.equal(state.botListVisible, true);
      assert.equal(state.chatViewVisible, true);
      assert.equal(state.ouwContentVisible, false);
      assert.equal(await page.locator('[data-ouw-view="files"]').count(), 0);
      return state;
    }),
  },
  {
    id: 'E1-T1-02',
    tier: 1,
    area: 'E1',
    title: 'UI segmented 2-state toggle Bot <-> Session round-trip',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T1-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await switchPerspectiveViaUI(page, 'projects');
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'projects view' });
      const sState = await readPerspectiveState(page);
      assert.equal(sState.ouwView, 'projects');
      assert.equal(sState.ouwListVisible, true);
      assert.equal(sState.botListVisible, false);

      await switchPerspectiveViaUI(page, 'bots');
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, { label: 'bots view' });
      const bState = await readPerspectiveState(page);
      assert.equal(bState.ouwView, 'bots');
      assert.equal(bState.botListVisible, true);
      assert.equal(bState.chatViewVisible, true);
      return { sState, bState };
    }),
  },
  {
    id: 'E1-T1-03',
    tier: 1,
    area: 'E1',
    title: 'Keyboard shortcut Cmd/Ctrl+Shift+M toggles perspective without character leak',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T1-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const chatInput = page.locator(SELECTORS.chatInput);
      await chatInput.fill('draft-before-shortcut');
      await chatInput.focus();
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'shortcut to projects' });
      assert.equal(await readPerspectiveState(page).then(s => s.ouwView), 'projects');

      await openSessionThread(page, 'session-s1');
      const sesInput = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first();
      await sesInput.fill('session-draft-clean');
      await sesInput.focus();
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, { label: 'shortcut back to bots' });
      assert.equal(await chatInput.inputValue(), 'draft-before-shortcut');
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'shortcut back to projects' });
      assert.equal(await sesInput.inputValue(), 'session-draft-clean');
    }),
  },
  {
    id: 'E1-T1-04',
    tier: 1,
    area: 'E1',
    title: 'Removal of files from left-rail level-1 switcher and settings',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T1-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const switcherViews = await page.evaluate(() => Array.from(document.querySelectorAll('.ouw-switcher-tab, [data-ouw-perspective-toggle], #btn-workspace-perspective [data-perspective-icon]:not([hidden])'))
        .map(el => el.dataset.ouwView || el.dataset.ouwPerspectiveToggle || el.dataset.perspectiveIcon));
      assert.ok(!switcherViews.includes('files'), `Unexpected files view in switcher: ${JSON.stringify(switcherViews)}`);
      const seenViews = new Set();
      for (let i = 0; i < 4; i++) {
        seenViews.add(await readPerspectiveState(page).then(s => s.ouwView));
        await pressPerspectiveShortcut(page);
        await settleFrames(page);
      }
      assert.deepEqual([...seenViews].sort(), ['bots', 'projects']);
      await page.locator(SELECTORS.btnSettings).click();
      await page.locator(SELECTORS.setMask).waitFor({ state: 'visible' });
      const filesCheckbox = await page.locator('#set-sidebar-view-files').count();
      const visibleFilesCheckbox = filesCheckbox > 0 ? await page.locator('#set-sidebar-view-files').isVisible() : false;
      assert.equal(visibleFilesCheckbox, false, 'files level-1 view checkbox must not be exposed');
      await page.locator(SELECTORS.setClose).click();
    }),
  },
  {
    id: 'E1-T1-05',
    tier: 1,
    area: 'E1',
    title: 'Restart preference persistence and zero files fallback',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T1-05', appPath, withServer: false }, async ({ ctx, launch, close }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await ensureSessionMode(page);
      await until(async () => {
        const wsState = await workspaceState(page);
        return wsState?.preferences?.experimentalMainPerspective === 'projects';
      }, 'experimentalMainPerspective=projects persisted', 10000);
      const prefs = await page.evaluate(() => window.grokbot.loadState());
      assert.ok(!Array.isArray(prefs.sidebarViews) || !prefs.sidebarViews.includes('files'), 'sidebarViews must exclude files');
      await close();

      const relaunch = await launch({ waitForPerspectiveBtn: true, waitForChatInput: false });
      const stateAfter = await readPerspectiveState(relaunch.page);
      assert.equal(stateAfter.ouwView, 'projects', `Expected persisted startup view 'projects' after restart, got ${stateAfter.ouwView}`);
      assert.notEqual(stateAfter.ouwView, 'files');
      assert.equal(stateAfter.chatViewVisible, false);
      assert.equal(stateAfter.ouwContentVisible, true);
      assert.equal(stateAfter.ouwListVisible, true);
      assert.equal(stateAfter.botListVisible, false);
    }),
  },
  {
    id: 'E1-T1-06',
    tier: 1,
    area: 'E1',
    title: 'Sidebar 2-state toggle and rail perspective button stay synchronized',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T1-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await switchPerspectiveViaUI(page, 'projects');
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'projects synced' });
      const railIconSession = await page.evaluate(() => {
        const icons = Array.from(document.querySelectorAll('#btn-workspace-perspective [data-perspective-icon]'))
          .filter(el => !el.hidden && el.getClientRects().length > 0)
          .map(el => el.dataset.perspectiveIcon);
        return icons;
      });
      if (await page.locator(SELECTORS.btnWorkspacePerspective).isVisible()) {
        assert.deepEqual(railIconSession, ['projects']);
        await page.locator(SELECTORS.btnWorkspacePerspective).click();
        await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, { label: 'rail click returns to bots' });
      } else {
        await switchPerspectiveViaUI(page, 'bots');
        await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, { label: 'toggle returns to bots' });
      }
      const toggleBot = await locatePerspectiveToggle(page, 'bots');
      assert.ok(toggleBot, 'Bot toggle must exist');
    }),
  },

  // ======================== E1 Tier 2 (6) ========================
  {
    id: 'E1-T2-01',
    tier: 2,
    area: 'E1',
    title: 'Keyboard event repeat=true on Cmd/Ctrl+Shift+M is ignored',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T2-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      assert.equal((await readPerspectiveState(page)).ouwView, 'bots');
      await page.evaluate(() => {
        const isMac = navigator.platform.toLowerCase().includes('mac');
        const evt = new KeyboardEvent('keydown', {
          key: 'M',
          code: 'KeyM',
          shiftKey: true,
          metaKey: isMac,
          ctrlKey: !isMac,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        (document.activeElement || document.body).dispatchEvent(evt);
      });
      await settleFrames(page);
      assert.equal((await readPerspectiveState(page)).ouwView, 'bots', 'repeat: true must be ignored');
    }),
  },
  {
    id: 'E1-T2-02',
    tier: 2,
    area: 'E1',
    title: 'IME compositionstart in chat input blocks Cmd/Ctrl+Shift+M switch',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T2-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const input = page.locator(SELECTORS.chatInput);
      await input.focus();
      await input.evaluate(el => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' }));
      });
      await pressPerspectiveShortcut(page);
      await settleFrames(page);
      assert.equal((await readPerspectiveState(page)).ouwView, 'bots', 'IME composing must block perspective shortcut');
      await input.evaluate(el => {
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
      });
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'shortcut works after compositionend' });
    }),
  },
  {
    id: 'E1-T2-03',
    tier: 2,
    area: 'E1',
    title: 'Open modal blocks Cmd/Ctrl+Shift+M; closing modal restores shortcut',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T2-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await page.locator(SELECTORS.btnSettings).click();
      await page.locator(SELECTORS.setMask).waitFor({ state: 'visible' });
      await pressPerspectiveShortcut(page);
      await settleFrames(page);
      assert.equal((await readPerspectiveState(page)).ouwView, 'bots', 'open settings modal must block shortcut');
      await page.locator(SELECTORS.setClose).click();
      await page.locator(SELECTORS.setMask).waitFor({ state: 'hidden' });
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'shortcut works after modal close' });
    }),
  },
  {
    id: 'E1-T2-04',
    tier: 2,
    area: 'E1',
    title: 'Rapid 10x burst toggle converges cleanly without pageerror',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T2-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      for (let i = 0; i < 10; i++) {
        await pressPerspectiveShortcut(page);
      }
      await settleFrames(page);
      const st = await readPerspectiveState(page);
      if (st.ouwView === 'bots') {
        assert.equal(st.botListVisible, true);
        assert.equal(st.chatViewVisible, true);
        assert.equal(st.ouwContentVisible, false);
      } else {
        assert.equal(st.ouwView, 'projects');
        assert.equal(st.ouwListVisible, true);
        assert.equal(st.ouwContentVisible, true);
        assert.equal(st.chatViewVisible, false);
      }
    }),
  },
  {
    id: 'E1-T2-05',
    tier: 2,
    area: 'E1',
    title: 'Legacy files navigationView and sidebarViews normalize cleanly without level-1 files',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T2-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, {
        withThreads: true,
        extraPrefs: { experimentalMainPerspective: 'files' },
        extraStoreState: { sidebarViews: ['bots', 'projects', 'files'], navigationView: 'files' },
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await readPerspectiveState(page);
      assert.ok(st.ouwView === 'bots' || st.ouwView === 'projects', `Legacy 'files' must normalize, got ${st.ouwView}`);
      assert.equal(await page.locator('[data-ouw-view="files"]').count(), 0);
    }),
  },
  {
    id: 'E1-T2-06',
    tier: 2,
    area: 'E1',
    title: 'Coexistence with Cmd/Ctrl+Shift+S sidebar collapse keeps Session readable >=248px',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E1-T2-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true, width: 1440, height: 900 });
      const collapseShortcut = process.platform === 'darwin' ? 'Shift+Meta+s' : 'Control+Shift+s';
      const sidebarWidth = () => page.locator(SELECTORS.sidebar).evaluate(n => Math.round(n.getBoundingClientRect().width));
      await page.keyboard.press(collapseShortcut);
      assert.equal(await sidebarWidth(), 60);
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'projects view' });
      assert.ok(await sidebarWidth() >= 248, 'Session mode must expand collapsed sidebar to >=248px');
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, { label: 'back to bots' });
      assert.equal(await sidebarWidth(), 60, 'Returning to Bot mode restores collapsed sidebar preference');
    }),
  },

  // ======================== E2 Tier 1 (6) ========================
  {
    id: 'E2-T1-01',
    tier: 1,
    area: 'E2',
    title: 'Bot -> Session with no prior Session lands on clean Session empty/picker state',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T1-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      assert.equal((await readPerspectiveState(page)).chatViewVisible, true);
      await ensureSessionMode(page);
      const st = await readPerspectiveState(page);
      assert.equal(st.chatViewVisible, false, 'Bot #chat-view must hide when switching to Session mode');
      assert.equal(st.ouwContentVisible, true, 'Session .ouw-content must become visible');
      const landing = await locateSessionEmptyState(page);
      assert.ok(landing && landing.visible, 'Session empty/picker state must render cleanly');
    }),
  },
  {
    id: 'E2-T1-02',
    tier: 1,
    area: 'E2',
    title: 'Session -> Bot -> Session synchronously switches center chat window and restores S1',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T1-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      assert.match((await readPerspectiveState(page)).ouwTitle, /(?:Session S1|工程负责人 A \/ 工程：双视角工程甲)/);
      await ensureBotMode(page);
      let st = await readPerspectiveState(page);
      assert.equal(st.chatViewVisible, true);
      assert.equal(st.ouwContentVisible, false);
      await ensureSessionMode(page);
      st = await readPerspectiveState(page);
      assert.equal(st.chatViewVisible, false);
      assert.equal(st.ouwContentVisible, true);
      assert.match(st.ouwTitle, /(?:Session S1|工程负责人 A \/ 工程：双视角工程甲)/);
      assert.equal(await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).isVisible(), true);
    }),
  },
  {
    id: 'E2-T1-03',
    tier: 1,
    area: 'E2',
    title: 'Selecting another Bot in Bot mode preserves Session memory without clearing activePageKey',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T1-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureBotMode(page);
      await selectBot(page, 'bot-b');
      assert.equal((await readPerspectiveState(page)).chatViewVisible, true);
      await ensureSessionMode(page);
      assert.equal(await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).isVisible(), true,
        'selectVisibleBot must NOT destroy Session activePageKey');
    }),
  },
  {
    id: 'E2-T1-04',
    tier: 1,
    area: 'E2',
    title: 'Native read-only CodexThread center switch round-trip creates zero unified Threads',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T1-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { codexInfo } = await seedBasicPerspectiveFixture(ctx, null, { withThreads: true, withNative: true, withRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      const beforeCount = (await workspaceState(page)).threads.length;
      const nativeId = codexInfo.nativeThreadId('native-s1');
      await openNativeCodexThread(page, nativeId);
      assert.match(await page.locator(SELECTORS.ouwCodexMessageList).innerText(), /原生回复记录/);
      await ensureBotMode(page);
      assert.equal((await readPerspectiveState(page)).chatViewVisible, true);
      await ensureSessionMode(page);
      assert.match(await page.locator(SELECTORS.ouwCodexMessageList).innerText(), /原生回复记录/);
      const afterCount = (await workspaceState(page)).threads.length;
      assert.equal(afterCount, beforeCount, 'Native CodexThread switch must not synthesize unified Threads');
    }),
  },
  {
    id: 'E2-T1-05',
    tier: 1,
    area: 'E2',
    title: 'Bot-mode FileRef preview stays isolated from Session mode active page',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T1-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedBasicPerspectiveFixture(ctx, null, { withThreads: true, withRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureBotMode(page);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const group = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.root1.id));
      await group.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await group.evaluate(n => n.open))) await group.locator(':scope > summary').click();
      const fileItem = group.locator(SELECTORS.treeFileItem).first();
      await fileItem.waitFor({ state: 'visible' });
      await fileItem.click();
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible' });
      await ensureSessionMode(page);
      assert.equal(await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).isVisible(), true);
      await ensureBotMode(page);
      assert.equal(await page.locator(SELECTORS.ouwFileContent).isVisible(), true, 'Bot mode FileRef preview must remain visible on return');
      assert.equal(await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).isVisible(), false, 'Session thread must stay hidden in Bot mode');
      const botState = await readPerspectiveState(page);
      assert.equal(botState.chatViewVisible, false, 'FileRef preview occupies center pane until closed');
      await page.locator(SELECTORS.ouwCloseButton).first().click();
      await waitForPagePredicate(
        page,
        () => {
          const cv = document.querySelector('#chat-view');
          const ouw = document.querySelector('section.ouw-content');
          return Boolean(cv && getComputedStyle(cv).display !== 'none' && (!ouw || ouw.hidden || getComputedStyle(ouw).display === 'none'));
        },
        null,
        { label: 'Bot chat restored after closing FileRef preview' }
      );
    }),
  },
  {
    id: 'E2-T1-06',
    tier: 1,
    area: 'E2',
    title: 'Session empty-state picker launches selected Session into center pane',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T1-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await ensureSessionMode(page);
      const pickerRow = page.locator('section.ouw-content [data-ouw-experiment-task-thread="session-s2"]').first();
      await pickerRow.waitFor({ state: 'visible', timeout: 10000 });
      await pickerRow.click();
      await waitForPagePredicate(
        page,
        () => Boolean(document.querySelector('[data-ouw-page-ref="Thread:session-s2"]:not([hidden])')),
        null,
        { label: 'Session S2 launched from picker' }
      );
      assert.match((await readPerspectiveState(page)).ouwTitle, /(?:Session S2|协作 BOT B \/ 工程：双视角工程甲)/);
    }),
  },

  // ======================== E2 Tier 2 (6) ========================
  {
    id: 'E2-T2-01',
    tier: 2,
    area: 'E2',
    title: 'Empty workspace (0 threads, 0 native sessions) switches to clean Session empty state',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T2-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: false, withNative: false });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await ensureSessionMode(page);
      const st = await readPerspectiveState(page);
      assert.equal(st.chatViewVisible, false);
      assert.equal(st.ouwContentVisible, true);
    }),
  },
  {
    id: 'E2-T2-02',
    tier: 2,
    area: 'E2',
    title: 'Bot board/space subview switch round-trips cleanly without overlapping #chat-view and .ouw-content',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T2-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const boardTab = page.locator('.view-tab[data-view="board"]').first();
      await boardTab.waitFor({ state: 'visible', timeout: 10000 });
      await boardTab.click();
      await waitForPagePredicate(page, () => !document.querySelector('#board-view')?.classList.contains('hidden'), null, { label: 'board visible' });
      await ensureSessionMode(page);
      assert.equal((await readPerspectiveState(page)).ouwContentVisible, true);
      assert.equal(await page.locator(SELECTORS.boardView).isVisible(), false);
      await ensureBotMode(page);
      assert.equal((await readPerspectiveState(page)).ouwContentVisible, false);
      assert.equal(await page.locator(SELECTORS.boardView).isVisible(), true, 'Board subview must restore cleanly on return to Bot mode');
    }),
  },
  {
    id: 'E2-T2-03',
    tier: 2,
    area: 'E2',
    title: '.ouw-close-button vs perspective toggle produces deterministic state with zero orphan pages',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T2-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      assert.equal(await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).isVisible(), true);
      const closeBtn = page.locator(SELECTORS.ouwCloseButton).first();
      await closeBtn.waitFor({ state: 'visible', timeout: 10000 });
      await closeBtn.click();
      await waitForPagePredicate(
        page,
        () => document.querySelectorAll('.ouw-page:not([hidden])').length === 0,
        null,
        { label: '.ouw-page closed after .ouw-close-button click' }
      );
      const afterClose = await readPerspectiveState(page);
      assert.equal(afterClose.ouwView, 'projects');
      assert.equal(afterClose.chatViewVisible, false);
      assert.equal(afterClose.ouwContentVisible, true);
      const landing = await locateSessionEmptyState(page);
      assert.ok(landing && landing.visible, 'Session empty/picker state must render after closing page');
      assert.equal(await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).isVisible().catch(() => false), false);

      await ensureBotMode(page);
      const botState = await readPerspectiveState(page);
      assert.equal(botState.chatViewVisible, true);
      assert.equal(botState.ouwContentVisible, false);
      assert.equal(await page.locator(SELECTORS.ouwVisiblePage).count(), 0, 'Bot mode must have zero visible .ouw-page');

      await ensureSessionMode(page);
      const sessionAgain = await readPerspectiveState(page);
      assert.equal(sessionAgain.chatViewVisible, false);
      assert.equal(sessionAgain.ouwContentVisible, true);
      assert.equal(await page.locator(SELECTORS.ouwVisiblePage).count(), 0, 'Closed .ouw-page must not resurrect after Bot <-> Session toggle');
    }),
  },
  {
    id: 'E2-T2-04',
    tier: 2,
    area: 'E2',
    title: 'Multi-Bot switching (Bot A -> Bot B -> Bot A) retains Session S1 and distinct Bot histories',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T2-04', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBasicPerspectiveFixture(ctx, serverInfo, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await sendBotMessageAndWaitIdle(page, 'MSG_FOR_BOT_A', { expectedReply: 'BOT_REPLY:MSG_FOR_BOT_A' });
      await selectBot(page, 'bot-b');
      await sendBotMessageAndWaitIdle(page, 'MSG_FOR_BOT_B', { expectedReply: 'BOT_REPLY:MSG_FOR_BOT_B' });
      await openSessionThread(page, 'session-s1');
      await ensureBotMode(page);
      assert.match(await page.locator(SELECTORS.messages).innerText(), /BOT_REPLY:MSG_FOR_BOT_B/);
      await selectBot(page, 'bot-a');
      assert.match(await page.locator(SELECTORS.messages).innerText(), /BOT_REPLY:MSG_FOR_BOT_A/);
      await ensureSessionMode(page);
      assert.equal(await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).isVisible(), true);
    }),
  },
  {
    id: 'E2-T2-05',
    tier: 2,
    area: 'E2',
    title: 'Mid-load held unifiedWorkspaceDetail IPC race never pops .ouw-content over #chat-view',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T2-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });
      await ensureSessionMode(page);
      // Install a temporary IPC delay gate on unified-workspace:detail for session-s2
      await app.evaluate(({ ipcMain }) => {
        const orig = ipcMain._invokeHandlers.get('unified-workspace:detail');
        if (!orig) return;
        globalThis.__origDetailHandler = orig;
        globalThis.__releaseHeldDetail = null;
        ipcMain._invokeHandlers.set('unified-workspace:detail', async (event, input) => {
          if (input?.ref?.id === 'session-s2') {
            await new Promise(resolve => { globalThis.__releaseHeldDetail = resolve; });
          }
          return orig(event, input);
        });
      });
      await page.locator(SELECTORS.ouwTaskThreadRow('session-s2')).first().click();
      await until(
        () => app.evaluate(() => typeof globalThis.__releaseHeldDetail === 'function'),
        'held detail IPC for session-s2',
        10000
      );
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, { label: 'switched to bots mid-IPC' });
      await app.evaluate(({ ipcMain }) => {
        if (globalThis.__releaseHeldDetail) globalThis.__releaseHeldDetail();
        if (globalThis.__origDetailHandler) {
          ipcMain._invokeHandlers.set('unified-workspace:detail', globalThis.__origDetailHandler);
        }
      });
      await settleFrames(page);
      const st = await readPerspectiveState(page);
      assert.equal(st.ouwView, 'bots');
      assert.equal(st.chatViewVisible, true);
      assert.equal(st.ouwContentVisible, false, 'Stale detail IPC must not overlay .ouw-content onto Bot mode');
    }),
  },
  {
    id: 'E2-T2-06',
    tier: 2,
    area: 'E2',
    title: 'OPENBOT_NO_FOREGROUND=1 keeps win.isFocused() === false across perspective switches',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E2-T2-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });
      await ensureSessionMode(page);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await ensureBotMode(page);
      const focused = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => w.isFocused()));
      assert.equal(focused, false, 'Background test window must never steal focus under OPENBOT_NO_FOREGROUND=1');
    }),
  },

  // ======================== E3 Tier 1 (6) ========================
  {
    id: 'E3-T1-01',
    tier: 1,
    area: 'E3',
    title: 'Bot personalComposer draft, selectionStart, selectionEnd, direction, and scrollTop preserved',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T1-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const draft = Array.from({ length: 30 }, (_, i) => `Bot draft line ${i + 1} content`).join('\n');
      const chatInput = page.locator(SELECTORS.chatInput);
      await chatInput.fill(draft);
      await chatInput.evaluate(el => {
        el.setSelectionRange(18, 26, 'backward');
        el.scrollTop = 90;
      });
      const expectedScroll = await chatInput.evaluate(el => el.scrollTop);
      await openSessionThread(page, 'session-s1');
      await page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first().fill('Session temporary text');
      await ensureBotMode(page);
      const restored = await chatInput.evaluate(el => ({
        value: el.value,
        start: el.selectionStart,
        end: el.selectionEnd,
        direction: el.selectionDirection,
        scrollTop: el.scrollTop,
      }));
      assert.equal(restored.value, draft);
      assert.equal(restored.start, 18);
      assert.equal(restored.end, 26);
      assert.equal(restored.direction, 'backward');
      assert.ok(Math.abs(restored.scrollTop - expectedScroll) <= 4, `scrollTop mismatch: ${restored.scrollTop} vs ${expectedScroll}`);
    }),
  },
  {
    id: 'E3-T1-02',
    tier: 1,
    area: 'E3',
    title: 'Session .ouw-composer-input draft, selection, and scrollTop preserved and persisted',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T1-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      const sesDraft = Array.from({ length: 24 }, (_, i) => `Session draft row ${i + 1}`).join('\n');
      const sesInput = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first();
      await sesInput.fill(sesDraft);
      await sesInput.evaluate(el => {
        el.setSelectionRange(4, 15);
        el.scrollTop = 70;
      });
      const expectedScroll = await sesInput.evaluate(el => el.scrollTop);
      await ensureBotMode(page);
      await page.locator(SELECTORS.chatInput).fill('Bot edit in between');
      await ensureSessionMode(page);
      const restored = await sesInput.evaluate(el => ({
        value: el.value,
        start: el.selectionStart,
        end: el.selectionEnd,
        scrollTop: el.scrollTop,
      }));
      assert.equal(restored.value, sesDraft);
      assert.equal(restored.start, 4);
      assert.equal(restored.end, 15);
      assert.ok(Math.abs(restored.scrollTop - expectedScroll) <= 4);
      const detail = await workspaceDetail(page, { type: 'Thread', id: 'session-s1' });
      assert.equal(detail.draft?.text, sesDraft);
    }),
  },
  {
    id: 'E3-T1-03',
    tier: 1,
    area: 'E3',
    title: 'Bot importedContexts chips remain intact across mode switches',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T1-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, {
        withThreads: true,
        bots: [
          makeBot('bot-a', '工程负责人 A', {
            harness: 'dsh',
            importedContexts: [
              { id: 'ctx-1', title: '上下文一', text: '内容 A' },
              { id: 'ctx-2', title: '上下文二', text: '内容 B' },
            ],
          }),
          makeBot('bot-b', '协作 BOT B', { harness: 'dsh' }),
        ],
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      assert.equal(await page.locator(SELECTORS.composerCtxChip).count(), 2);
      await openSessionThread(page, 'session-s1');
      await ensureBotMode(page);
      assert.equal(await page.locator(SELECTORS.composerCtxChip).count(), 2, 'importedContexts must survive mode round-trip');
    }),
  },
  {
    id: 'E3-T1-04',
    tier: 1,
    area: 'E3',
    title: 'Session .ouw-page-host scrollTop and subview preserved across mode switches',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T1-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await page.evaluate(() => {
        const host = document.querySelector('section.ouw-content .ouw-page-host');
        if (host) {
          const spacer = document.createElement('div');
          spacer.style.height = '1800px';
          host.querySelector('.ouw-page:not([hidden])')?.appendChild(spacer);
          host.scrollTop = 260;
        }
      });
      const scrollBefore = await page.locator(SELECTORS.ouwPageHost).evaluate(el => el.scrollTop);
      assert.ok(scrollBefore > 100);
      await ensureBotMode(page);
      await ensureSessionMode(page);
      const scrollAfter = await page.locator(SELECTORS.ouwPageHost).evaluate(el => el.scrollTop);
      assert.ok(Math.abs(scrollAfter - scrollBefore) <= 5, `Session scrollTop lost: ${scrollAfter} vs ${scrollBefore}`);
    }),
  },
  {
    id: 'E3-T1-05',
    tier: 1,
    area: 'E3',
    title: 'Active Bot background run completes uninterrupted while user is in Session mode',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T1-05', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedBasicPerspectiveFixture(ctx, serverInfo, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await page.locator(SELECTORS.chatInput).fill('[HOLD_REQUEST] BOT_BACKGROUND_STREAM');
      await page.locator(SELECTORS.btnSend).click();
      await server.waitForHeldCount(1);

      await openSessionThread(page, 'session-s1');
      server.releaseRequest(0, 'BACKGROUND_BOT_COMPLETED');
      await until(() => server.modelCalls[0]?.completed === true, 'background Bot request completed', 15000);
      await settleFrames(page);

      await ensureBotMode(page);
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#messages')?.innerText || '').includes('BACKGROUND_BOT_COMPLETED'),
        null,
        { label: 'background Bot reply rendered' }
      );
      assert.equal(server.modelCalls[0].aborted, false, 'Switching to Session mode must not abort Bot request');
    }),
  },
  {
    id: 'E3-T1-06',
    tier: 1,
    area: 'E3',
    title: 'Active Session background run completes uninterrupted while user is in Bot mode',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T1-06', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      const { installFakeAgentShims } = require('./dual-perspective/fixtures');
      installFakeAgentShims(ctx.binDir, { logPath: ctx.fakeLogPath, releaseDir: ctx.runDir });
      await seedBasicPerspectiveFixture(ctx, serverInfo, {
        withThreads: true,
        withRepo: true,
        threads: [
          { id: 'session-s1', title: 'Session S1', botId: 'bot-a', taskKey: 'task1', projectKey: 'proj1', rootKey: 'root1', executionChoice: 'agent:opencode' },
          { id: 'session-s2', title: 'Session S2', botId: 'bot-b', projectKey: 'proj1' },
        ],
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      const state = await workspaceState(page);
      const cmdRes = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: state.scopeRevision,
        operationId: 'e3-t1-06-run',
        action: 'sendThread',
        threadId: 'session-s1',
        text: '[HOLD_WORKTREE] SESSION_BG_RUN',
      });
      assert.equal(cmdRes.ok, true, JSON.stringify(cmdRes));
      assert.ok(cmdRes.runId, 'sendThread must return runId');
      await until(
        () => fs.readdirSync(ctx.runDir).some(name => name.startsWith('holding-')),
        'opencode holding worktree across mode switch',
        15000
      );
      await ensureBotMode(page);
      fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
      await waitForThreadRunSettled(page, { threadId: 'session-s1', runId: cmdRes.runId });
      await ensureSessionMode(page);
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('.ouw-page:not([hidden])')?.innerText || '').includes('HOLD_RELEASED'),
        null,
        { label: 'Session background run output rendered on return' }
      );
    }),
  },

  // ======================== E3 Tier 2 (6) ========================
  {
    id: 'E3-T2-01',
    tier: 2,
    area: 'E3',
    title: 'Bot mid-IME composition switch keeps text on Bot A and never leaks to Session composer',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T2-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const chatInput = page.locator(SELECTORS.chatInput);
      await chatInput.focus();
      await chatInput.evaluate(el => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'ceshi' }));
        el.value = '测试中文草稿';
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: '测试中文草稿' }));
      });
      await openSessionThread(page, 'session-s1');
      const sesInput = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first();
      assert.equal(await sesInput.inputValue(), '', 'Bot IME text must not leak into Session composer');
      await ensureBotMode(page);
      await chatInput.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '测试中文草稿' })));
      assert.equal(await chatInput.inputValue(), '测试中文草稿');
    }),
  },
  {
    id: 'E3-T2-02',
    tier: 2,
    area: 'E3',
    title: 'Session mid-IME composition switch keeps text on Session S1 and never leaks to Bot input',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T2-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      const sesInput = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first();
      await sesInput.focus();
      await sesInput.evaluate(el => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'huihua' }));
        el.value = '会话中文草稿';
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: '会话中文草稿' }));
      });
      await ensureBotMode(page);
      assert.equal(await page.locator(SELECTORS.chatInput).inputValue(), '', 'Session IME text must not leak into Bot input');
      await ensureSessionMode(page);
      await sesInput.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '会话中文草稿' })));
      assert.equal(await sesInput.inputValue(), '会话中文草稿');
    }),
  },
  {
    id: 'E3-T2-03',
    tier: 2,
    area: 'E3',
    title: 'saveDraft IPC failure keeps in-memory Session draft intact on return',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T2-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await app.evaluate(({ ipcMain }) => {
        const orig = ipcMain._invokeHandlers.get('unified-workspace:command');
        globalThis.__origCmd = orig;
        ipcMain._invokeHandlers.set('unified-workspace:command', async (event, input) => {
          if (input?.action === 'saveDraft') return { ok: false, code: 'DRAFT_SAVE_FAIL', message: 'Simulated write error' };
          return orig(event, input);
        });
      });
      const sesInput = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first();
      await sesInput.fill('IN_MEMORY_SESSION_DRAFT');
      await ensureBotMode(page);
      await ensureSessionMode(page);
      assert.equal(await sesInput.inputValue(), 'IN_MEMORY_SESSION_DRAFT');
      await app.evaluate(({ ipcMain }) => {
        if (globalThis.__origCmd) ipcMain._invokeHandlers.set('unified-workspace:command', globalThis.__origCmd);
      });
    }),
  },
  {
    id: 'E3-T2-04',
    tier: 2,
    area: 'E3',
    title: 'Bot deletion while in Session mode reconciles fallback Bot cleanly without reviving stale draft',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T2-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, {
        withThreads: true,
        bots: [
          makeBot('bot-a', 'Bot A', { harness: 'dsh' }),
          makeBot('bot-b', 'Bot B', { harness: 'dsh' }),
          makeBot('bot-c', 'Bot C', { harness: 'dsh' }),
        ],
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await selectBot(page, 'bot-c');
      await page.locator(SELECTORS.chatInput).fill('STALE_BOT_C_DRAFT');
      await openSessionThread(page, 'session-s1');
      await ensureBotMode(page);
      assert.equal(await page.locator(SELECTORS.chatInput).inputValue(), 'STALE_BOT_C_DRAFT');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabProfile);
      const advToggle = page.locator('#inspector-advanced-toggle');
      if (await advToggle.count() > 0 && await advToggle.getAttribute('aria-expanded') !== 'true') {
        await advToggle.click();
      }
      const dangerToggle = page.locator('#inspector-danger-toggle');
      if (await dangerToggle.count() > 0 && !(await page.locator('#inspector-danger').evaluate(d => d.open))) {
        await dangerToggle.click();
      }
      await page.locator('#btn-del').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#btn-del').click();
      await page.locator('#del-yes').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#del-yes').click();
      await page.locator(SELECTORS.botRow('bot-c')).waitFor({ state: 'detached', timeout: 10000 });
      await ensureSessionMode(page);
      await ensureBotMode(page);
      const st = await readPerspectiveState(page);
      assert.equal(st.chatViewVisible, true);
      assert.equal(await page.locator(SELECTORS.botRow('bot-c')).count(), 0);
      assert.notEqual(await page.locator(SELECTORS.chatInput).inputValue(), 'STALE_BOT_C_DRAFT');
    }),
  },
  {
    id: 'E3-T2-05',
    tier: 2,
    area: 'E3',
    title: 'Canceling an active Bot run from opposite mode never corrupts draft or Session state',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T2-05', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedBasicPerspectiveFixture(ctx, serverInfo, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await page.locator(SELECTORS.chatInput).fill('[SLOW_BOT] ABORT_TEST');
      await page.locator(SELECTORS.btnSend).click();
      await server.waitForHeldCount(1);
      await openSessionThread(page, 'session-s1');
      await page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first().fill('KEEP_SESSION_DRAFT');
      server.abortRequest(0);
      await waitForPagePredicate(
        page,
        () => !document.querySelector('#btn-send')?.classList?.contains('stop'),
        null,
        { label: '#btn-send returned to idle after abort' }
      );
      assert.equal(await page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first().inputValue(), 'KEEP_SESSION_DRAFT');
      await ensureBotMode(page);
      assert.equal((await readPerspectiveState(page)).chatViewVisible, true);
      assert.equal(await page.locator(SELECTORS.btnSendStop).count(), 0);
    }),
  },
  {
    id: 'E3-T2-06',
    tier: 2,
    area: 'E3',
    title: 'Team Space composer remains isolated from personal Bot and personal Session drafts',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E3-T2-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBasicPerspectiveFixture(ctx, null, { withThreads: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const spaceRes = await page.evaluate(() => window.grokbot.orgWorkspaceCreate({
        name: '团队空间一',
        leaderBotId: 'bot-a',
        memberBotIds: ['bot-a', 'bot-b'],
        requestId: 'e3-t2-06-space',
      }));
      assert.ok(
        spaceRes && Array.isArray(spaceRes.spaces) && spaceRes.spaces.some(s => s.name === '团队空间一'),
        `orgWorkspaceCreate failed: ${JSON.stringify(spaceRes)}`
      );
      const spaceId = spaceRes.spaces.find(s => s.name === '团队空间一')?.id || spaceRes.spaces?.[0]?.id;
      assert.ok(spaceId, `Missing created spaceId: ${JSON.stringify(spaceRes)}`);

      await page.locator(SELECTORS.chatInput).fill('PERSONAL_BOT_DRAFT');
      await openSessionThread(page, 'session-s1');
      await page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first().fill('PERSONAL_SESSION_DRAFT');
      await ensureBotMode(page);

      await page.locator('#btn-more').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#btn-more').click();
      await page.locator('#more-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('#btn-space-mode').click();
      await page.locator('#space-mode-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 8000 });
      await page.locator(`[data-space-mode-select="${spaceId}"]`).click();

      await page.locator(SELECTORS.orgWorkspacesComposerInput).waitFor({ state: 'visible', timeout: 10000 });
      await page.locator(SELECTORS.orgWorkspacesComposerInput).fill('TEAM_SPACE_DRAFT');

      await ensureSessionMode(page);
      assert.equal(await page.locator(SELECTORS.ouwTaskThreadRow('session-s1')).count(), 0, 'Personal Session must stay isolated from Team Space');

      await ensureBotMode(page);
      await page.locator(SELECTORS.orgWorkspacesComposerInput).waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await page.locator(SELECTORS.orgWorkspacesComposerInput).inputValue(), 'TEAM_SPACE_DRAFT');

      await page.locator('#space-mode-trigger').click();
      await page.locator('#space-mode-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('#space-mode-menu [data-space-mode-all]').click();
      await page.locator(SELECTORS.chatInput).waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await page.locator(SELECTORS.chatInput).inputValue(), 'PERSONAL_BOT_DRAFT');

      await ensureSessionMode(page);
      assert.equal(await page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first().inputValue(), 'PERSONAL_SESSION_DRAFT');
    }),
  },
];

if (require.main === module) {
  runSpecCli({ specName: 'dual-perspective-perspectives', cases, root: ROOT }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { specName: 'perspectives', cases };
