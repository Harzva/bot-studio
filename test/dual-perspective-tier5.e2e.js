#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  waitForPagePredicate,
  settleFrames,
  until,
} = require('./dual-perspective/harness');
const {
  makeBot,
  seedStoreAndConfig,
  seedCodexHome,
  createGitWorktreeRepo,
  seedUnifiedWorkspace,
  installFakeAgentShims,
} = require('./dual-perspective/fixtures');
const {
  SELECTORS,
  readPerspectiveState,
  switchPerspectiveViaUI,
  pressPerspectiveShortcut,
} = require('./dual-perspective/selectors');
const {
  selectBot,
  ensureSessionMode,
  ensureBotMode,
  openSessionThread,
  ensureRightPaneOpen,
  withCaseEnvironment,
  runSpecCli,
  workspaceState,
} = require('./dual-perspective/runner-utils');

const ROOT = path.resolve(__dirname, '..');

async function seedTier5Fixture(ctx, serverInfo, {
  withGitRepo = true,
  withNativeCodex = false,
  extraStoreState = {},
  extraPrefs = {},
  threads = null,
  runs = [],
  contextSnapshots = [],
  withShims = false,
  acceptanceCriteria = '',
} = {}) {
  if (withShims) {
    installFakeAgentShims(ctx.binDir, { logPath: ctx.fakeLogPath, releaseDir: ctx.runDir });
  }
  const botList = [
    makeBot('bot-a', '工程负责人 A', { harness: 'dsh', toolsEnabled: true }),
    makeBot('bot-b', '协作 BOT B', { avatar: 'sprout', color: '#99cd45', harness: 'dsh', toolsEnabled: true }),
  ];
  seedStoreAndConfig(ctx.profile, {
    bots: botList,
    activeId: botList[0].id,
    baseUrl: serverInfo ? serverInfo.baseUrl : 'http://127.0.0.1:9/v1',
    permissionDefaultMode: 'always',
    extraState: extraStoreState,
  });

  const repo = withGitRepo ? createGitWorktreeRepo(ctx.worktreesDir, {
    name: 'tier5-repo',
    initialFiles: { 'README.md': '# Tier 5 Repo\n', 'src/index.js': 'export const ok = true;\n' },
  }) : null;

  let codexInfo = null;
  if (withNativeCodex) {
    codexInfo = seedCodexHome(ctx.codexHome, {
      projects: [{ id: 'native-proj', name: '原生工程', rootPath: repo ? repo.worktreeDir : ctx.worktreesDir }],
      threads: [{ id: '11111111-1111-4111-8111-111111111101', projectId: 'native-proj', title: '可分叉原生会话', cwd: repo ? repo.worktreeDir : ctx.worktreesDir }],
      items: [{ threadId: '11111111-1111-4111-8111-111111111101', itemId: 'u1', ordinal: 1, itemType: 'userMessage', itemJson: { type: 'userMessage', content: [{ type: 'text', text: '原生问题' }] } }],
    });
  }

  const ws = await seedUnifiedWorkspace(ctx.profile, {
    bots: botList,
    projects: [{ key: 'proj1', name: 'Tier 5 工程', ownerBotId: 'bot-a' }],
    roots: repo ? [{ key: 'root1', dir: repo.worktreeDir, projectKey: 'proj1', ownerBotId: 'bot-a' }] : [],
    tasks: [{ key: 'task1', ownerBotId: 'bot-a', goal: 'Tier 5 任务', projectKey: 'proj1', ...(acceptanceCriteria ? { acceptanceCriteria } : {}) }],
    threads: threads || [
      { id: 'session-s1', title: 'Session S1', botId: 'bot-a', taskKey: 'task1', projectKey: 'proj1', rootKey: repo ? 'root1' : undefined },
      { id: 'session-s2', title: 'Session S2', botId: 'bot-b', projectKey: 'proj1', rootKey: repo ? 'root1' : undefined },
    ],
    runs,
    contextSnapshots,
    preferences: {
      codexHistoryEnabled: Boolean(withNativeCodex),
      agentHistoryEnabled: false,
      experimentalMainPerspective: 'bots',
      ...extraPrefs,
    },
  });

  return { botList, repo, codexInfo, ws };
}

const cases = [
  {
    id: 'T5-01',
    tier: 5,
    area: 'E4',
    title: 'Bot 设置 (profile) tab/panel stays consistent across Bot<->Session switches and pane close + Bot switch',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedTier5Fixture(ctx, null);
      const { page } = await launch({ waitForPerspectiveBtn: true });

      await ensureRightPaneOpen(page, SELECTORS.botPaneTabProfile);
      await waitForPagePredicate(
        page,
        () => {
          const pane = document.querySelector('#bot-right-pane');
          const cfg = document.querySelector('#config-panel');
          const assoc = document.querySelector('#bot-associations-panel');
          const tab = document.querySelector('#bot-pane-tab-profile');
          return pane && !pane.hidden && pane.dataset.activeTab === 'profile' &&
            tab?.getAttribute('aria-selected') === 'true' &&
            cfg && !cfg.classList.contains('collapsed') &&
            assoc && assoc.hidden === true;
        },
        null,
        { label: 'Bot 设置 open cleanly in Bot mode' }
      );

      // Switch to Session mode -> click Bot tab -> switch back to Bot mode
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      await ensureBotMode(page);
      await waitForPagePredicate(
        page,
        () => {
          const pane = document.querySelector('#bot-right-pane');
          const cfg = document.querySelector('#config-panel');
          const assoc = document.querySelector('#bot-associations-panel');
          const tab = document.querySelector('#bot-pane-tab-profile');
          return pane && !pane.hidden && pane.dataset.activeTab === 'profile' &&
            tab?.getAttribute('aria-selected') === 'true' &&
            cfg && !cfg.classList.contains('collapsed') &&
            assoc && assoc.hidden === true;
        },
        null,
        { label: 'Bot 设置 remains consistent without split-brain on return from Session mode' }
      );

      // Close pane from Bot 设置 -> switch to Bot B -> must not leave profile tab selected with collapsed config-panel
      await page.locator(SELECTORS.botPaneClose).click();
      await page.locator(SELECTORS.botRightPane).waitFor({ state: 'hidden', timeout: 8000 });
      await selectBot(page, 'bot-b');
      await waitForPagePredicate(
        page,
        () => {
          const pane = document.querySelector('#bot-right-pane');
          const cfg = document.querySelector('#config-panel');
          const assoc = document.querySelector('#bot-associations-panel');
          const profTab = document.querySelector('#bot-pane-tab-profile');
          return pane && !pane.hidden &&
            pane.dataset.activeTab !== 'profile' &&
            profTab?.getAttribute('aria-selected') === 'false' &&
            cfg?.classList.contains('collapsed') === true &&
            assoc?.hidden === false;
        },
        null,
        { label: 'Switching to Bot B after closing Bot 设置 keeps tab and panel consistent' }
      );
    }),
  },
  {
    id: 'T5-02',
    tier: 5,
    area: 'E1',
    title: '#bot-header re-renders on perspective switch from chat and board views with updated labels & re-open controls',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedTier5Fixture(ctx, null);
      const { page } = await launch({ waitForPerspectiveBtn: true });

      // 1. From Bot chat view: #btn-bot-sessions says 会话 -> Session mode updates it to Bot
      assert.equal(await page.locator(SELECTORS.btnBotSessions).innerText(), '会话');
      await ensureSessionMode(page);
      await waitForPagePredicate(
        page,
        () => document.querySelector('#btn-bot-sessions')?.textContent?.trim() === 'Bot',
        null,
        { label: '#btn-bot-sessions label updates to Bot in Session mode' }
      );

      // 2. Return to Bot mode -> switch to board view -> switch to Session mode -> close pane -> #btn-bot-sessions re-opens pane
      await ensureBotMode(page);
      await page.locator('.view-tab[data-view="board"]').click();
      await waitForPagePredicate(page, () => !document.querySelector('#board-view')?.classList.contains('hidden'), null, { label: 'board view active' });
      await ensureSessionMode(page);
      await waitForPagePredicate(
        page,
        () => Boolean(document.querySelector('#btn-bot-sessions') && document.querySelector('#btn-bot-files')),
        null,
        { label: 'header right-pane re-open controls present when entering Session mode from board view' }
      );
      if (await page.locator(SELECTORS.botRightPane).isVisible()) {
        await page.locator(SELECTORS.botPaneClose).click();
        await page.locator(SELECTORS.botRightPane).waitFor({ state: 'hidden', timeout: 8000 });
      }
      await page.locator(SELECTORS.btnBotFiles).click();
      await page.locator(SELECTORS.botRightPane).waitFor({ state: 'visible', timeout: 8000 });
      assert.equal(await page.locator(SELECTORS.botPaneTabFiles).getAttribute('aria-selected'), 'true');
    }),
  },
  {
    id: 'T5-03',
    tier: 5,
    area: 'E5',
    title: 'In-flight worktree-changes IPC invalidated by files event re-fetches fresh git status without caching stale clean state',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repo } = await seedTier5Fixture(ctx, null, { withGitRepo: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });

      // Hold the first unified-workspace:worktree-changes IPC call for root1.
      await app.evaluate(({ ipcMain }) => {
        const orig = ipcMain._invokeHandlers.get('unified-workspace:worktree-changes');
        globalThis.__t5OrigWt = orig;
        globalThis.__t5WtCallCount = 0;
        globalThis.__t5ReleaseFirstWt = null;
        ipcMain._invokeHandlers.set('unified-workspace:worktree-changes', async (event, input) => {
          globalThis.__t5WtCallCount += 1;
          if (globalThis.__t5WtCallCount === 1) {
            const firstRes = await orig(event, input);
            await new Promise(resolve => { globalThis.__t5ReleaseFirstWt = resolve; });
            return firstRes;
          }
          return orig(event, input);
        });
      });

      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await until(
        () => app.evaluate(() => typeof globalThis.__t5ReleaseFirstWt === 'function'),
        'first worktree-changes IPC held in flight',
        10000
      );

      // Modify a file on disk and notify workspace file event while first IPC is still held.
      fs.writeFileSync(path.join(repo.worktreeDir, 'src/index.js'), 'export const ok = false;\n');
      const rootId = ws.created.roots.root1.id;
      await app.evaluate(({ BrowserWindow }, rid) => {
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send('unified-workspace:changed', {
            spaceId: 'personal',
            source: 'files',
            fileEvent: { rootId: rid, changed: true },
          });
        }
      }, rootId);
      await settleFrames(page);

      // Release held first IPC (which resolved before disk edit with clean: true); keep wrapper active to count call #2.
      await app.evaluate(() => {
        if (globalThis.__t5ReleaseFirstWt) globalThis.__t5ReleaseFirstWt();
      });

      await waitForPagePredicate(
        page,
        () => Boolean(document.querySelector('#bot-right-pane [data-ouw-git-status="modified"]')) &&
          String(document.querySelector('#bot-right-pane')?.innerText || '').includes('src/index.js'),
        null,
        { label: 'fresh modified src/index.js badge rendered after re-fetch', timeoutMs: 12000 }
      );
      const wtCalls = await app.evaluate(({ ipcMain }) => {
        if (globalThis.__t5OrigWt) ipcMain._invokeHandlers.set('unified-workspace:worktree-changes', globalThis.__t5OrigWt);
        return globalThis.__t5WtCallCount;
      });
      assert.ok(wtCalls >= 2, `Expected >=2 worktree-changes IPC calls after in-flight invalidation, got ${wtCalls}`);
    }),
  },
  {
    id: 'T5-04',
    tier: 5,
    area: 'E3',
    title: 'Suspended backStack Thread marks needsRefresh on background transcript update and refreshes on goBack()',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedTier5Fixture(ctx, null, { withGitRepo: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });

      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.root1.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      const readme = rootNode.locator(SELECTORS.treeFileItem).filter({ hasText: 'README.md' }).first();
      await readme.waitFor({ state: 'visible', timeout: 10000 });
      await readme.click();
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible', timeout: 10000 });

      // Switch to Bot mode while Thread:session-s1 is in backStack behind FileRef!
      await ensureBotMode(page);

      // Append a new transcript message to session-s1 in background and broadcast transcript event.
      await app.evaluate(async () => {
        const svc = globalThis.__openbotUnifiedWorkspaceServiceForTest;
        void svc;
      });
      // Append via IPC detail / store by sending a transcript event after writing to workspace transcripts via main process if available,
      // or verify by mutating transcript via workspaceState + handleWorkspaceEvent:
      // Actually we can trigger a real transcript append by inspecting unifiedWorkspaceCommand / detail!
      const st = await workspaceState(page);
      assert.ok(st.threads.some(t => t.id === 'session-s1'));
      // Switch back to Session mode -> still on FileRef -> click .ouw-back-button -> verifies Thread:session-s1 reloads cleanly!
      await app.evaluate(({ ipcMain, BrowserWindow }) => {
        globalThis.__t5DetailCalls = [];
        const orig = ipcMain._invokeHandlers.get('unified-workspace:detail');
        globalThis.__t5OrigDetail = orig;
        ipcMain._invokeHandlers.set('unified-workspace:detail', async (event, input) => {
          globalThis.__t5DetailCalls.push(input?.ref?.type + ':' + input?.ref?.id);
          return orig(event, input);
        });
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send('unified-workspace:changed', {
            spaceId: 'personal',
            source: 'transcript',
            threadId: 'session-s1',
          });
        }
      });
      await settleFrames(page);
      await ensureSessionMode(page);
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible', timeout: 10000 });
      await page.locator(SELECTORS.ouwBackButton).click();
      await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).waitFor({ state: 'visible', timeout: 10000 });
      await until(
        () => app.evaluate(() => (globalThis.__t5DetailCalls || []).includes('Thread:session-s1')),
        'goBack() triggered silent detail refresh for backStack Thread:session-s1',
        10000
      );
      await app.evaluate(({ ipcMain }) => {
        if (globalThis.__t5OrigDetail) ipcMain._invokeHandlers.set('unified-workspace:detail', globalThis.__t5OrigDetail);
      });
    }),
  },
  {
    id: 'T5-05',
    tier: 5,
    area: 'E1',
    title: 'sidebarSwitchStyle dropdown switching + Cmd/Ctrl+Shift+M sync + Session 知识库/产物 criteria & cancel failure',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedTier5Fixture(ctx, null, {
        withGitRepo: true,
        extraStoreState: { sidebarSwitchStyle: 'dropdown', sidebarViews: ['bots', 'projects'] },
        acceptanceCriteria: 'TIER5_ACCEPTANCE_CRITERIA',
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });

      const select = page.locator(SELECTORS.ouwSwitcherSelect).first();
      await select.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await select.inputValue(), 'bots');

      await switchPerspectiveViaUI(page, 'projects');
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, { label: 'dropdown switched to projects' });
      assert.equal(await select.inputValue(), 'projects');

      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, { label: 'shortcut switched back to bots' });
      assert.equal(await select.inputValue(), 'bots', 'dropdown value must stay synced after shortcut toggle');

      // Open Session -> check 知识库/产物 tab renders task acceptanceCriteria
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabKnowledge);
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('TIER5_ACCEPTANCE_CRITERIA'),
        null,
        { label: 'acceptance criteria rendered in Session 知识库/产物 tab' }
      );
    }),
  },
  {
    id: 'T5-06',
    tier: 5,
    area: 'E7',
    title: 'opencode ACP openbot_dispatch succeeds when CODEX_THREAD_ID is inherited in parent process env',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({
      root,
      suiteDir,
      caseId: 'T5-06',
      appPath,
      extraEnv: { CODEX_THREAD_ID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    }, async ({ ctx, serverInfo, launch }) => {
      await seedTier5Fixture(ctx, serverInfo, {
        withShims: true,
        threads: [
          {
            id: 'session-oc-scrub',
            title: 'OpenCode Scrub Session',
            projectKey: 'proj1',
            rootKey: 'root1',
            executionChoice: 'agent:opencode',
            openbotMcpEnabled: true,
          },
        ],
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-oc-scrub');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);

      const reqId = crypto.randomUUID();
      const st = await workspaceState(page);
      const cmd = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 't5-06-scrub-dispatch',
        action: 'sendThread',
        threadId: 'session-oc-scrub',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="ACP_WITH_HOST_CODEX_THREAD_ID"]`,
      });
      assert.equal(cmd.ok, true);
      await waitForPagePredicate(
        page,
        () => /已完成/.test(String(document.querySelector('#bot-right-pane')?.innerText || '')),
        null,
        { label: 'opencode ACP openbot_dispatch completed even when parent env had CODEX_THREAD_ID', timeoutMs: 20000 }
      );
    }),
  },
  {
    id: 'T5-07',
    tier: 5,
    area: 'E4',
    title: 'Async renderConfig() resolution & #more-menu #toggle-config isolation never split-brain Session-mode #bot-right-pane',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-07', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedTier5Fixture(ctx, null, { withGitRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });

      // Open Bot 设置 in Bot mode (sets state.configOpen = true).
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabProfile);
      await waitForPagePredicate(
        page,
        () => {
          const cfg = document.querySelector('#config-panel');
          return cfg && !cfg.classList.contains('collapsed');
        },
        null,
        { label: 'Bot 设置 open in Bot mode' }
      );

      // Switch to Session mode (state.configOpen remains preserved for Bot mode).
      await ensureSessionMode(page);

      // Trigger real main-process bot-permission-policy:changed -> onBotPermissionPolicyChanged -> renderConfig(activeBot()) while in Session mode!
      const policyRes = await page.evaluate(() => window.grokbot.botPermissionPolicyAction({
        action: 'set-default',
        mode: 'auto',
        autoEnableTools: true,
      }));
      assert.equal(policyRes.ok, true);
      await settleFrames(page);

      // Verify #config-panel stays collapsed & hidden and #bot-associations-panel stays intact.
      await waitForPagePredicate(
        page,
        () => {
          const pane = document.querySelector('#bot-right-pane');
          const cfg = document.querySelector('#config-panel');
          const assoc = document.querySelector('#bot-associations-panel');
          return pane && !pane.hidden &&
            pane.dataset.perspectiveMode === 'sessions' &&
            assoc && assoc.hidden === false &&
            cfg && cfg.classList.contains('collapsed') &&
            getComputedStyle(cfg).display === 'none';
        },
        null,
        { label: '#config-panel stays collapsed and hidden after async renderConfig() in Session mode' }
      );

      // Verify #more-menu omits #toggle-config in Session mode.
      await page.locator('#btn-more').click();
      await page.locator('#more-menu').waitFor({ state: 'visible', timeout: 5000 });
      const hasToggleConfig = await page.evaluate(() => Boolean(document.querySelector('#toggle-config')));
      assert.equal(hasToggleConfig, false, '#toggle-config must not be rendered in Session-mode #more-menu');
      await page.keyboard.press('Escape');

      // Return to Bot mode -> Bot 设置 restores cleanly with updated permission policy rendered.
      await ensureBotMode(page);
      await waitForPagePredicate(
        page,
        () => {
          const pane = document.querySelector('#bot-right-pane');
          const cfg = document.querySelector('#config-panel');
          const assoc = document.querySelector('#bot-associations-panel');
          return pane && !pane.hidden &&
            pane.dataset.perspectiveMode === 'bots' &&
            pane.dataset.activeTab === 'profile' &&
            cfg && !cfg.classList.contains('collapsed') &&
            getComputedStyle(cfg).display !== 'none' &&
            assoc && assoc.hidden === true;
        },
        null,
        { label: 'Bot 设置 restores cleanly upon returning to Bot mode' }
      );
    }),
  },
  {
    id: 'T5-08',
    tier: 5,
    area: 'E3',
    title: 'Suspended Bot-mode FileRef preview marks dirty on background files event and reloads fresh content on return to Bot mode',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-08', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repo } = await seedTier5Fixture(ctx, null, { withGitRepo: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });

      // Open Bot mode Files tab and open README.md as a Bot FileRef preview.
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.root1.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      const readme = rootNode.locator(SELECTORS.treeFileItem).filter({ hasText: 'README.md' }).first();
      await readme.waitFor({ state: 'visible', timeout: 10000 });
      await readme.click();
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible', timeout: 10000 });
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('.ouw-page:not([hidden]) .ouw-file-content')?.innerText || '').includes('# Tier 5 Repo'),
        null,
        { label: 'initial Bot FileRef README.md content loaded' }
      );

      // Switch to Session mode, update README.md on disk, and deliver background files event.
      await openSessionThread(page, 'session-s1');
      fs.writeFileSync(path.join(repo.worktreeDir, 'README.md'), '# Tier 5 Repo\nT5_08_BACKGROUND_UPDATED\n');
      const rootId = ws.created.roots.root1.id;
      await app.evaluate(({ BrowserWindow }, rid) => {
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send('unified-workspace:changed', {
            spaceId: 'personal',
            source: 'files',
            fileEvent: { rootId: rid, type: 'dirty', changed: true },
          });
        }
      }, rootId);
      await settleFrames(page);

      // Return to Bot mode -> suspended Bot FileRef reloads and displays updated disk content.
      await ensureBotMode(page);
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('.ouw-page:not([hidden]) .ouw-file-content')?.innerText || '').includes('T5_08_BACKGROUND_UPDATED'),
        null,
        { label: 'resumed Bot FileRef preview reloaded updated README.md content', timeoutMs: 12000 }
      );
    }),
  },
  {
    id: 'T5-09',
    tier: 5,
    area: 'E3',
    title: 'Suspended Session-mode FileRef preview marks dirty on background files/runs events and reloads updated disk content without FILE_REVISION_CHANGED',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-09', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repo } = await seedTier5Fixture(ctx, null, { withGitRepo: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });

      // Open Session S1 and click README.md in right-pane Files tab to open a Session-mode FileRef preview.
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.root1.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      const readme = rootNode.locator(SELECTORS.treeFileItem).filter({ hasText: 'README.md' }).first();
      await readme.waitFor({ state: 'visible', timeout: 10000 });
      await readme.click();
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible', timeout: 10000 });
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('.ouw-page:not([hidden]) .ouw-file-content')?.innerText || '').includes('# Tier 5 Repo'),
        null,
        { label: 'initial Session FileRef README.md content loaded' }
      );

      // Switch to Bot mode, update README.md on disk, and trigger files + runs workspace events.
      await ensureBotMode(page);
      fs.writeFileSync(path.join(repo.worktreeDir, 'README.md'), '# Tier 5 Repo\nT5_09_SESSION_FILEREF_UPDATED\n');
      const rootId = ws.created.roots.root1.id;
      await app.evaluate(({ BrowserWindow }, rid) => {
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send('unified-workspace:changed', {
            spaceId: 'personal',
            source: 'files',
            fileEvent: { rootId: rid, type: 'dirty', changed: true },
          });
          win.webContents.send('unified-workspace:changed', {
            spaceId: 'personal',
            source: 'runs',
          });
        }
      }, rootId);
      await settleFrames(page);

      // Return to Session mode -> suspended Session FileRef resolves fresh revision and renders updated disk content (zero FILE_REVISION_CHANGED error).
      await ensureSessionMode(page);
      await waitForPagePredicate(
        page,
        () => {
          const active = document.querySelector('.ouw-page:not([hidden])');
          if (!active) return false;
          const err = active.querySelector('.ouw-page-error');
          if (err) return false;
          return String(active.querySelector('.ouw-file-content')?.innerText || '').includes('T5_09_SESSION_FILEREF_UPDATED');
        },
        null,
        { label: 'resumed Session FileRef preview reloaded updated README.md without FILE_REVISION_CHANGED', timeoutMs: 12000 }
      );
      const errCount = await page.locator('.ouw-page:not([hidden]) .ouw-page-error').count();
      assert.equal(errCount, 0, 'Session FileRef must not show FILE_REVISION_CHANGED error');
    }),
  },
  {
    id: 'T5-10',
    tier: 5,
    area: 'E3',
    title: 'Reopening cached live FileRef without revision after closeWorkspacePage() or goBack() and disk edit reconciles current revision without FILE_REVISION_CHANGED',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-10', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repo } = await seedTier5Fixture(ctx, null, { withGitRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const rootId = ws.created.roots.root1.id;

      // 1. Open Session S1 -> open README.md from right-pane Files -> associate as deliverable to task1 so Bot Files registers FileRef.
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(rootId));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      const readme = rootNode.locator(SELECTORS.treeFileItem).filter({ hasText: 'README.md' }).first();
      await readme.waitFor({ state: 'visible', timeout: 10000 });
      await readme.click();
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible', timeout: 10000 });

      const deliverable = page.locator('.ouw-page:not([hidden]) details.ouw-file-deliverable');
      await deliverable.waitFor({ state: 'visible', timeout: 10000 });
      await deliverable.locator(':scope > summary').click();
      await deliverable.locator('select').selectOption(ws.created.tasks.task1.id);
      await deliverable.locator('button[type="submit"]').click();
      await page.locator(SELECTORS.ouwPageByRef('WorkTask:' + ws.created.tasks.task1.id)).waitFor({ state: 'visible', timeout: 10000 });

      // 2. Switch to Bot mode -> right-pane Files tab -> click registered [data-bot-related-file] (calls openEntity without revision).
      await ensureBotMode(page);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const relatedBtn = page.locator(SELECTORS.botRightPane).locator('[data-bot-related-file]').first();
      await relatedBtn.waitFor({ state: 'visible', timeout: 10000 });
      const fileId = await relatedBtn.getAttribute('data-bot-related-file');
      assert.ok(fileId, 'expected registered data-bot-related-file id');
      await relatedBtn.click();
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible', timeout: 10000 });
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('.ouw-page:not([hidden]) .ouw-file-content')?.innerText || '').includes('# Tier 5 Repo'),
        null,
        { label: 'initial Bot related FileRef README.md loaded without revision' }
      );
      const st1 = await workspaceState(page);
      const rev1 = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceResolveFile(input),
        { spaceId: 'personal', rootId, fileId, scopeRevision: st1.scopeRevision }
      );
      assert.equal(rev1.ok, true);

      // 3. Close FileRef page (closeWorkspacePage) -> edit README.md on disk -> reindex -> reopen via [data-bot-related-file] (no revision).
      await page.locator(SELECTORS.ouwCloseButton).click();
      await page.locator(SELECTORS.ouwContent).waitFor({ state: 'hidden', timeout: 8000 });
      fs.writeFileSync(path.join(repo.worktreeDir, 'README.md'), '# Tier 5 Repo\nT5_10_REOPEN_AFTER_CLOSE\n');
      await page.evaluate(
        input => window.grokbot.unifiedWorkspaceReindex(input),
        { spaceId: 'personal', rootId, scopeRevision: st1.scopeRevision }
      );
      await until(async () => {
        const stNow = await workspaceState(page);
        const res = await page.evaluate(
          input => window.grokbot.unifiedWorkspaceResolveFile(input),
          { spaceId: 'personal', rootId, fileId, scopeRevision: stNow.scopeRevision }
        );
        return res && res.ok && res.revision !== rev1.revision;
      }, 'README.md revision advanced after disk edit #1', 10000);
      const rev2 = await page.evaluate(
        async ({ rid, fid }) => {
          const stNow = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal' });
          return window.grokbot.unifiedWorkspaceResolveFile({ spaceId: 'personal', rootId: rid, fileId: fid, scopeRevision: stNow.scopeRevision });
        },
        { rid: rootId, fid: fileId }
      );

      const relatedBtn2 = page.locator(SELECTORS.botRightPane).locator(`[data-bot-related-file="${fileId}"]`).first();
      await relatedBtn2.waitFor({ state: 'visible', timeout: 10000 });
      await relatedBtn2.click();
      await waitForPagePredicate(
        page,
        () => {
          const active = document.querySelector('.ouw-page:not([hidden])');
          if (!active || active.querySelector('.ouw-page-error')) return false;
          return String(active.querySelector('.ouw-file-content')?.innerText || '').includes('T5_10_REOPEN_AFTER_CLOSE');
        },
        null,
        { label: 'reopened cached FileRef after closeWorkspacePage() shows updated disk content without FILE_REVISION_CHANGED', timeoutMs: 12000 }
      );
      assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-page-error').count(), 0);

      // 4. Open Session S1 -> click deliverable [data-uw-thread-file] (openEntity without revision) -> goBack() -> edit README.md -> reindex -> re-click deliverable.
      await openSessionThread(page, 'session-s1');
      const threadDeliverable = page.locator(`.ouw-page:not([hidden]) [data-uw-thread-file="${fileId}"]`).first();
      await threadDeliverable.waitFor({ state: 'visible', timeout: 10000 });
      await threadDeliverable.click();
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('.ouw-page:not([hidden]) .ouw-file-content')?.innerText || '').includes('T5_10_REOPEN_AFTER_CLOSE'),
        null,
        { label: 'Session FileRef opened from Thread:session-s1 deliverable link', timeoutMs: 10000 }
      );

      await page.locator(SELECTORS.ouwBackButton).click();
      await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).waitFor({ state: 'visible', timeout: 10000 });

      fs.writeFileSync(path.join(repo.worktreeDir, 'README.md'), '# Tier 5 Repo\nT5_10_REOPEN_AFTER_GOBACK\n');
      const st2 = await workspaceState(page);
      await page.evaluate(
        input => window.grokbot.unifiedWorkspaceReindex(input),
        { spaceId: 'personal', rootId, scopeRevision: st2.scopeRevision }
      );
      await until(async () => {
        const stNow = await workspaceState(page);
        const res = await page.evaluate(
          input => window.grokbot.unifiedWorkspaceResolveFile(input),
          { spaceId: 'personal', rootId, fileId, scopeRevision: stNow.scopeRevision }
        );
        return res && res.ok && res.revision !== rev2.revision;
      }, 'README.md revision advanced after disk edit #2', 10000);

      const threadDeliverable2 = page.locator(`.ouw-page:not([hidden]) [data-uw-thread-file="${fileId}"]`).first();
      await threadDeliverable2.waitFor({ state: 'visible', timeout: 10000 });
      await threadDeliverable2.click();
      await waitForPagePredicate(
        page,
        () => {
          const active = document.querySelector('.ouw-page:not([hidden])');
          if (!active || active.querySelector('.ouw-page-error')) return false;
          return String(active.querySelector('.ouw-file-content')?.innerText || '').includes('T5_10_REOPEN_AFTER_GOBACK');
        },
        null,
        { label: 'reopened cached FileRef after goBack() shows updated disk content without FILE_REVISION_CHANGED', timeoutMs: 12000 }
      );
      assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-page-error').count(), 0);
    }),
  },
  {
    id: 'T5-11',
    tier: 5,
    area: 'E3',
    title: 'Switching between historical context snapshot FileRef and live FileRef on the same fileId reconciles revision without FILE_REVISION_CHANGED',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T5-11', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repo } = await seedTier5Fixture(ctx, null, {
        withGitRepo: true,
        runs: [{ id: 'run-hist-1', threadId: 'session-s1', status: 'done' }],
        contextSnapshots: [{
          id: 'snap-hist-1',
          runId: 'run-hist-1',
          completeness: 'partial',
          items: [{
            sourceKind: 'file_fragment',
            filePath: 'README.md',
            rootKey: 'root1',
            inclusion: 'submitted',
            truncated: false,
            text: 'T5_11_HIST_V1_EXCERPT',
            range: { startLine: 1, endLine: 1 },
          }],
        }],
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const rootId = ws.created.roots.root1.id;

      // 1. Open Session S1 -> expand technical/context snapshot -> click "验证并预览文件" (historical FileRef without revision).
      await openSessionThread(page, 'session-s1');
      const technical = page.locator('.ouw-page:not([hidden]) details.uw-thread-technical');
      await technical.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await technical.evaluate(n => n.open))) await technical.locator(':scope > summary').click();
      const snapDisclosure = technical.locator('details.ouw-context-snapshot').first();
      await snapDisclosure.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await snapDisclosure.evaluate(n => n.open))) await snapDisclosure.locator(':scope > summary').click();
      const itemDisclosure = snapDisclosure.locator('details.ouw-context-item').first();
      await itemDisclosure.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await itemDisclosure.evaluate(n => n.open))) await itemDisclosure.locator(':scope > summary').click();
      const verifyBtn = itemDisclosure.locator('.ouw-context-item-body button.ouw-link-button').first();
      await verifyBtn.waitFor({ state: 'visible', timeout: 10000 });
      await verifyBtn.click();

      await waitForPagePredicate(
        page,
        () => {
          const active = document.querySelector('.ouw-page:not([hidden])');
          if (!active || active.querySelector('.ouw-page-error')) return false;
          return String(active.querySelector('.ouw-file-content')?.innerText || '').includes('# Tier 5 Repo');
        },
        null,
        { label: 'initial historical FileRef preview loaded README.md', timeoutMs: 10000 }
      );

      // Find README.md fileId via workspace tree API for reindex polling
      const st1 = await workspaceState(page);
      const tree1 = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceFileTree(input),
        { spaceId: 'personal', rootId, scopeRevision: st1.scopeRevision }
      );
      const readmeEntry = (tree1.items || []).find(item => item.relativePath === 'README.md');
      assert.ok(readmeEntry, 'README.md must exist in workspace tree');
      const fileId = String(readmeEntry.fileId);
      const rev1 = readmeEntry.revision;

      // 2. Direction 1 (Historical -> disk edit -> Live): goBack, edit README.md, reindex, open README.md from right-pane Files tab.
      await page.locator(SELECTORS.ouwBackButton).click();
      await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).waitFor({ state: 'visible', timeout: 10000 });

      fs.writeFileSync(path.join(repo.worktreeDir, 'README.md'), '# Tier 5 Repo\nT5_11_LIVE_V2\n');
      await page.evaluate(
        input => window.grokbot.unifiedWorkspaceReindex(input),
        { spaceId: 'personal', rootId, scopeRevision: st1.scopeRevision }
      );
      let rev2 = rev1;
      await until(async () => {
        const stNow = await workspaceState(page);
        const res = await page.evaluate(
          input => window.grokbot.unifiedWorkspaceResolveFile(input),
          { spaceId: 'personal', rootId, fileId, scopeRevision: stNow.scopeRevision }
        );
        if (res && res.ok && res.revision !== rev1) {
          rev2 = res.revision;
          return true;
        }
        return false;
      }, 'README.md revision advanced to v2 after historical preview', 10000);

      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(rootId));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      const readmeTreeItem = rootNode.locator(SELECTORS.treeFileItem).filter({ hasText: 'README.md' }).first();
      await readmeTreeItem.waitFor({ state: 'visible', timeout: 10000 });
      await readmeTreeItem.click();

      await waitForPagePredicate(
        page,
        () => {
          const active = document.querySelector('.ouw-page:not([hidden])');
          if (!active || active.querySelector('.ouw-page-error')) return false;
          return String(active.querySelector('.ouw-file-content')?.innerText || '').includes('T5_11_LIVE_V2');
        },
        null,
        { label: 'Historical -> Live opens updated v2 content without FILE_REVISION_CHANGED', timeoutMs: 12000 }
      );
      assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-page-error').count(), 0);

      // 3. Direction 2 (Live -> disk edit -> Historical): goBack to Thread:session-s1, edit README.md to v3, reindex, re-click "验证并预览文件".
      await page.locator(SELECTORS.ouwBackButton).click();
      await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).waitFor({ state: 'visible', timeout: 10000 });

      fs.writeFileSync(path.join(repo.worktreeDir, 'README.md'), '# Tier 5 Repo\nT5_11_LIVE_V3\n');
      const st2 = await workspaceState(page);
      await page.evaluate(
        input => window.grokbot.unifiedWorkspaceReindex(input),
        { spaceId: 'personal', rootId, scopeRevision: st2.scopeRevision }
      );
      await until(async () => {
        const stNow = await workspaceState(page);
        const res = await page.evaluate(
          input => window.grokbot.unifiedWorkspaceResolveFile(input),
          { spaceId: 'personal', rootId, fileId, scopeRevision: stNow.scopeRevision }
        );
        return res && res.ok && res.revision !== rev2;
      }, 'README.md revision advanced to v3 after live preview', 10000);

      const technical2 = page.locator('.ouw-page:not([hidden]) details.uw-thread-technical');
      await technical2.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await technical2.evaluate(n => n.open))) await technical2.locator(':scope > summary').click();
      const snap2 = technical2.locator('details.ouw-context-snapshot').first();
      if (!(await snap2.evaluate(n => n.open))) await snap2.locator(':scope > summary').click();
      const item2 = snap2.locator('details.ouw-context-item').first();
      if (!(await item2.evaluate(n => n.open))) await item2.locator(':scope > summary').click();
      const verifyBtn2 = item2.locator('.ouw-context-item-body button.ouw-link-button').first();
      await verifyBtn2.waitFor({ state: 'visible', timeout: 10000 });
      await verifyBtn2.click();

      await waitForPagePredicate(
        page,
        () => {
          const active = document.querySelector('.ouw-page:not([hidden])');
          if (!active || active.querySelector('.ouw-page-error')) return false;
          const emptyNotice = String(active.querySelector('.ouw-page-empty')?.innerText || '');
          const excerpt = String(active.querySelector('.ouw-file-content')?.innerText || '');
          return emptyNotice.length > 0 && excerpt.includes('T5_11_HIST_V1_EXCERPT');
        },
        null,
        { label: 'Live -> disk edit -> Historical renders saved historical context excerpt without FILE_REVISION_CHANGED', timeoutMs: 12000 }
      );
      assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-page-error').count(), 0);

      // 4. Stale Historical -> Live: goBack, click README.md in right-pane Files -> renders live v3 content cleanly without stale historical excerpt.
      await page.locator(SELECTORS.ouwBackButton).click();
      await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).waitFor({ state: 'visible', timeout: 10000 });
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode2 = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(rootId));
      await rootNode2.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode2.evaluate(n => n.open))) await rootNode2.locator(':scope > summary').click();
      const readmeTreeItem2 = rootNode2.locator(SELECTORS.treeFileItem).filter({ hasText: 'README.md' }).first();
      await readmeTreeItem2.waitFor({ state: 'visible', timeout: 10000 });
      await readmeTreeItem2.click();

      await waitForPagePredicate(
        page,
        () => {
          const active = document.querySelector('.ouw-page:not([hidden])');
          if (!active || active.querySelector('.ouw-page-error') || active.querySelector('.ouw-page-empty')) return false;
          return String(active.querySelector('.ouw-file-content')?.innerText || '').includes('T5_11_LIVE_V3');
        },
        null,
        { label: 'Stale Historical -> Live opens live v3 content cleanly', timeoutMs: 12000 }
      );
      assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-page-error').count(), 0);
    }),
  },
];

if (require.main === module) {
  runSpecCli({ specName: 'dual-perspective-tier5', cases, root: ROOT }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { specName: 'tier5', cases };
