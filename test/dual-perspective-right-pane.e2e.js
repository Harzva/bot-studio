#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { waitForPagePredicate, resizeIsolatedWindow, setAppTheme, settleFrames, until } = require('./dual-perspective/harness');
const {
  makeBot,
  seedStoreAndConfig,
  seedCodexHome,
  createGitWorktreeRepo,
  seedUnifiedWorkspace,
} = require('./dual-perspective/fixtures');
const {
  SELECTORS,
  BOT_MODE_RIGHT_TABS,
  SESSION_MODE_RIGHT_TABS,
  readPerspectiveState,
  readLayoutRects,
  assertNonOverlappingColumns,
  locateMcpToggleInSessionSettings,
} = require('./dual-perspective/selectors');
const {
  selectBot,
  ensureSessionMode,
  ensureBotMode,
  openSessionThread,
  openNativeCodexThread,
  ensureRightPaneOpen,
  withCaseEnvironment,
  runSpecCli,
  workspaceState,
} = require('./dual-perspective/runner-utils');

const ROOT = path.resolve(__dirname, '..');

async function seedRightPaneFixture(ctx, {
  withGitRepo = true,
  withPlainFolder = false,
  withSymlinkOutside = false,
  withNativeCodex = false,
  withDshBot = false,
  withSpecialChars = false,
  dirtyFiles = {},
  stagedFiles = {},
  untrackedFiles = {},
} = {}) {
  const botList = [
    makeBot('bot-a', '工程负责人 A', { harness: withDshBot ? 'dsh' : 'legacy', toolsEnabled: false }),
    makeBot('bot-b', '协作 BOT B', { avatar: 'sprout', color: '#99cd45', harness: 'legacy', toolsEnabled: false }),
  ];
  seedStoreAndConfig(ctx.profile, { bots: botList, activeId: botList[0].id });

  let repoA = null;
  if (withGitRepo) {
    const initial = {
      'README.md': '# Worktree Repo A\n',
      'src/tracked.js': 'export const value = 1;\n',
      'src/staged.js': 'export const staged = 1;\n',
      ...(withSpecialChars ? { '测试 目录/测试 变更文件.ts': 'export const cjk = true;\n' } : {}),
    };
    repoA = createGitWorktreeRepo(ctx.worktreesDir, {
      name: 'repo-a',
      initialFiles: initial,
      dirtyFiles,
      stagedFiles,
      untrackedFiles,
      symlinkOutside: withSymlinkOutside ? { linkName: 'escape-link.txt', content: 'OUTSIDE_SECRET_CONTENT\n' } : null,
    });
  }

  let plainDir = null;
  if (withPlainFolder) {
    plainDir = path.join(ctx.worktreesDir, 'plain-folder');
    fs.mkdirSync(plainDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(plainDir, 'notes.txt'), 'Plain non-git directory\n', { mode: 0o600 });
  }

  let codexInfo = null;
  if (withNativeCodex) {
    const outsideCwd = path.join(ctx.worktreesDir, 'unbound-external');
    fs.mkdirSync(outsideCwd, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(outsideCwd, 'external.txt'), 'OUTSIDE_UNBOUND_DATA\n', { mode: 0o600 });
    codexInfo = seedCodexHome(ctx.codexHome, {
      projects: [{ id: 'native-proj', name: '原生工程', rootPath: repoA ? repoA.worktreeDir : ctx.worktreesDir }],
      threads: [
        { id: 'native-bound', projectId: 'native-proj', title: '已绑定目录会话', cwd: repoA ? repoA.worktreeDir : ctx.worktreesDir },
        { id: 'native-unbound', projectId: 'native-proj', title: '未绑定目录会话', cwd: outsideCwd },
      ],
      items: [
        { threadId: 'native-bound', itemId: 'nb1', ordinal: 1, itemType: 'userMessage', itemJson: { type: 'userMessage', content: [{ type: 'text', text: '检查工作树' }] } },
        { threadId: 'native-unbound', itemId: 'nu1', ordinal: 1, itemType: 'userMessage', itemJson: { type: 'userMessage', content: [{ type: 'text', text: '未绑定目录' }] } },
      ],
    });
  }

  const roots = [];
  if (repoA) roots.push({ key: 'rootA', dir: repoA.worktreeDir, projectKey: 'projA', ownerBotId: 'bot-a' });
  if (plainDir) roots.push({ key: 'rootPlain', dir: plainDir, projectKey: 'projPlain', ownerBotId: 'bot-b' });

  const ws = await seedUnifiedWorkspace(ctx.profile, {
    bots: botList,
    projects: [
      { key: 'projA', name: 'Git 工程甲' },
      ...(plainDir ? [{ key: 'projPlain', name: '非 Git 工程乙' }] : []),
    ],
    roots,
    tasks: [
      { key: 'taskA', ownerBotId: 'bot-a', goal: '任务 A', projectKey: 'projA' },
      ...(plainDir ? [{ key: 'taskPlain', ownerBotId: 'bot-b', goal: '任务乙', projectKey: 'projPlain' }] : []),
    ],
    threads: [
      { id: 'session-s1', title: 'Session S1', botId: 'bot-a', participatingBotId: 'bot-b', taskKey: 'taskA', projectKey: 'projA' },
      { id: 'session-s2', title: 'Session S2', botId: 'bot-b', taskKey: plainDir ? 'taskPlain' : 'taskA', projectKey: plainDir ? 'projPlain' : 'projA' },
      {
        id: 'session-exec-only',
        title: '独立执行器会话',
        projectKey: repoA ? 'projA' : 'projPlain',
        rootKey: repoA ? 'rootA' : 'rootPlain',
        executionChoice: 'agent:opencode',
      },
    ],
    preferences: {
      codexHistoryEnabled: Boolean(withNativeCodex),
      agentHistoryEnabled: false,
      experimentalMainPerspective: 'bots',
    },
  });

  return { botList, repoA, plainDir, codexInfo, ws };
}

const cases = [
  // ======================== E4 Tier 1 (6) ========================
  {
    id: 'E4-T1-01',
    tier: 1,
    area: 'E4',
    title: 'Bot mode right-pane tablist displays Bot complementary tabs and hides Session-only tabs',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T1-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx, { withDshBot: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await ensureRightPaneOpen(page);
      const st = await readPerspectiveState(page);
      const ids = st.visibleTabs.map(t => t.id);
      assert.deepEqual(ids, BOT_MODE_RIGHT_TABS, `Unexpected Bot mode tabs: ${JSON.stringify(ids)}`);
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionBots).isVisible().catch(() => false), false);
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionSettings).isVisible().catch(() => false), false);
    }),
  },
  {
    id: 'E4-T1-02',
    tier: 1,
    area: 'E4',
    title: 'Session mode right-pane tablist displays Session complementary tabs and hides Bot-only tabs',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T1-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx, { withDshBot: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page);
      const st = await readPerspectiveState(page);
      const ids = st.visibleTabs.map(t => t.id);
      assert.deepEqual(ids, SESSION_MODE_RIGHT_TABS, `Unexpected Session mode tabs: ${JSON.stringify(ids)}`);
      assert.equal(await page.locator(SELECTORS.botPaneTabSessions).isVisible().catch(() => false), false);
      assert.equal(await page.locator(SELECTORS.botPaneTabDsh).isVisible().catch(() => false), false);
      assert.equal(await page.locator(SELECTORS.botPaneTabProfile).isVisible().catch(() => false), false);
    }),
  },
  {
    id: 'E4-T1-03',
    tier: 1,
    area: 'E4',
    title: 'Unified #bot-pane-tab-files works in Session mode even when decoupled from activeBot()',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T1-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-exec-only');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const st = await readPerspectiveState(page);
      assert.equal(st.rightPaneVisible, true);
      const filesTab = st.visibleTabs.find(t => t.id === 'bot-pane-tab-files');
      assert.ok(filesTab && filesTab.selected, 'Unified #bot-pane-tab-files must be selected in Session mode');
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
    }),
  },
  {
    id: 'E4-T1-04',
    tier: 1,
    area: 'E4',
    title: 'Per-mode remembered active right-pane tab survives Bot <-> Session switches',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T1-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabKnowledge);
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      await ensureBotMode(page);
      assert.equal(await page.locator(SELECTORS.botPaneTabKnowledge).getAttribute('aria-selected'), 'true');
      await ensureSessionMode(page);
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionBots).getAttribute('aria-selected'), 'true');
    }),
  },
  {
    id: 'E4-T1-05',
    tier: 1,
    area: 'E4',
    title: 'Keyboard tablist navigation (ArrowRight, End, Home) and Escape close',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T1-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const filesTab = page.locator(SELECTORS.botPaneTabFiles);
      await filesTab.focus();
      await filesTab.press('ArrowRight');
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionBots).getAttribute('aria-selected'), 'true');
      await page.locator(SELECTORS.botPaneTabSessionBots).press('End');
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionSettings).getAttribute('aria-selected'), 'true');
      await page.locator(SELECTORS.botPaneTabSessionSettings).press('Home');
      assert.equal(await page.locator(SELECTORS.botPaneTabFiles).getAttribute('aria-selected'), 'true');
      await filesTab.press('Escape');
      await page.locator(SELECTORS.botRightPane).waitFor({ state: 'hidden', timeout: 8000 });
    }),
  },
  {
    id: 'E4-T1-06',
    tier: 1,
    area: 'E4',
    title: 'Switching Sessions updates right-pane anchored content while preserving selected Session tab',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T1-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx, { withPlainFolder: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const text1 = await page.locator(SELECTORS.botRightPane).innerText();
      assert.match(text1, /工程负责人 A|协作 BOT B/);
      await openSessionThread(page, 'session-s2');
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionBots).getAttribute('aria-selected'), 'true');
      const text2 = await page.locator(SELECTORS.botRightPane).innerText();
      assert.match(text2, /协作 BOT B/);
    }),
  },

  // ======================== E4 Tier 2 (6) ========================
  {
    id: 'E4-T2-01',
    tier: 2,
    area: 'E4',
    title: 'Narrow 980x680 layout with right pane open has zero overflow and non-overlapping tabs',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T2-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx);
      const { page } = await launch({ waitForPerspectiveBtn: true, width: 980, height: 680 });
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      assertNonOverlappingColumns(await readLayoutRects(page), { allowRightOverlayBelowWidth: 1000 });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      assertNonOverlappingColumns(await readLayoutRects(page), { allowRightOverlayBelowWidth: 1000 });
      const tabOverlap = await page.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll('#bot-right-pane [role="tablist"] [role="tab"]:not([hidden])'))
          .map(t => t.getBoundingClientRect());
        for (let i = 1; i < tabs.length; i++) {
          if (tabs[i].left < tabs[i - 1].right - 2 && Math.abs(tabs[i].top - tabs[i - 1].top) < 10) return true;
        }
        return false;
      });
      assert.equal(tabOverlap, false, 'Right-pane tabs must not overlap at 980px width');
    }),
  },
  {
    id: 'E4-T2-02',
    tier: 2,
    area: 'E4',
    title: 'Stale right-pane unifiedWorkspaceDetail IPC never contaminates Session 文件 tab',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T2-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, { withPlainFolder: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });
      await selectBot(page, 'bot-b');
      await app.evaluate(({ ipcMain }) => {
        const orig = ipcMain._invokeHandlers.get('unified-workspace:detail');
        globalThis.__origRightPaneDetail = orig;
        globalThis.__releaseRightPaneDetail = null;
        ipcMain._invokeHandlers.set('unified-workspace:detail', async (event, input) => {
          if (input?.ref?.type === 'BotInstanceRef') {
            await new Promise(resolve => { globalThis.__releaseRightPaneDetail = resolve; });
          }
          return orig(event, input);
        });
      });
      await selectBot(page, 'bot-a');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await until(
        () => app.evaluate(() => typeof globalThis.__releaseRightPaneDetail === 'function'),
        'held BotInstanceRef detail IPC in right pane',
        10000
      );
      await openSessionThread(page, 'session-s2');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await app.evaluate(({ ipcMain }) => {
        if (globalThis.__releaseRightPaneDetail) globalThis.__releaseRightPaneDetail();
        if (globalThis.__origRightPaneDetail) ipcMain._invokeHandlers.set('unified-workspace:detail', globalThis.__origRightPaneDetail);
      });
      await settleFrames(page);
      const st = await readPerspectiveState(page);
      assert.equal(st.ouwView, 'projects');
      assert.equal(await page.locator(SELECTORS.botPaneTabFiles).getAttribute('aria-selected'), 'true');
      const rootPlainNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootPlain.id));
      await rootPlainNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootPlainNode.evaluate(n => n.open))) await rootPlainNode.locator(':scope > summary').click();
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('notes.txt'),
        null,
        { label: 'Session S2 notes.txt rendered in right pane' }
      );
      const paneText = await page.locator(SELECTORS.botRightPane).innerText();
      assert.match(paneText, /notes\.txt/);
      assert.doesNotMatch(paneText, /tracked\.js|README\.md/);
    }),
  },
  {
    id: 'E4-T2-03',
    tier: 2,
    area: 'E4',
    title: 'DSH plugin tab (#bot-pane-tab-dsh) gated strictly to Bot mode',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T2-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx, { withDshBot: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await ensureRightPaneOpen(page);
      assert.equal(await page.locator(SELECTORS.botPaneTabDsh).isVisible(), true);
      await openSessionThread(page, 'session-s1');
      assert.equal(await page.locator(SELECTORS.botPaneTabDsh).isVisible().catch(() => false), false);
      await ensureBotMode(page);
      assert.equal(await page.locator(SELECTORS.botPaneTabDsh).isVisible(), true);
    }),
  },
  {
    id: 'E4-T2-04',
    tier: 2,
    area: 'E4',
    title: 'Closing right pane via #bot-pane-close is remembered across mode round-trip',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T2-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await page.locator(SELECTORS.botPaneClose).click();
      await page.locator(SELECTORS.botRightPane).waitFor({ state: 'hidden' });
      await ensureBotMode(page);
      await ensureSessionMode(page);
      assert.equal(await page.locator(SELECTORS.botRightPane).isVisible(), false, 'Dismissed right pane stays closed for same context');
    }),
  },
  {
    id: 'E4-T2-05',
    tier: 2,
    area: 'E4',
    title: 'Read-only native CodexThread vs writable unified Thread in #bot-pane-tab-session-settings',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T2-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { codexInfo } = await seedRightPaneFixture(ctx, { withNativeCodex: true });
      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      const beforeCount = (await workspaceState(page)).threads.length;
      await openNativeCodexThread(page, codexInfo.nativeThreadId('native-bound'));
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionSettings);
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionSettings).getAttribute('aria-selected'), 'true');
      const nativeBodyInfo = await page.evaluate(() => {
        const children = Array.from(document.querySelectorAll('#bot-right-pane > :not(.bot-pane-header)'));
        const visibleText = children
          .filter(el => !el.hidden && !el.classList.contains('collapsed') && getComputedStyle(el).display !== 'none')
          .map(el => String(el.innerText || '').trim())
          .filter(Boolean)
          .join('\n');
        const writableControls = children.flatMap(el =>
          Array.from(el.querySelectorAll('input, select, textarea, button[role="switch"], [data-ouw-session-mcp-toggle], [data-ouw-session-executor]'))
        ).filter(ctrl => !ctrl.disabled && ctrl.getClientRects().length > 0 && !ctrl.closest('[hidden], .collapsed'));
        return { visibleText, writableControlCount: writableControls.length };
      });
      assert.ok(nativeBodyInfo.visibleText.length > 0, 'Native session settings body must render content');
      const nativeMcpToggle = await locateMcpToggleInSessionSettings(page);
      assert.ok(
        !nativeMcpToggle || await nativeMcpToggle.isDisabled(),
        'Read-only native CodexThread must not expose an enabled openbot-mcp toggle'
      );
      assert.equal(nativeBodyInfo.writableControlCount, 0, 'Read-only native CodexThread must not expose enabled mutation controls');
      assert.equal((await workspaceState(page)).threads.length, beforeCount, 'Viewing native settings must not create Thread');

      await openSessionThread(page, 'session-exec-only');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionSettings);
      assert.equal(await page.locator(SELECTORS.botPaneTabSessionSettings).getAttribute('aria-selected'), 'true');
      const unifiedMcpToggle = await locateMcpToggleInSessionSettings(page);
      assert.ok(unifiedMcpToggle, 'Writable unified Thread must expose openbot-mcp toggle in #bot-pane-tab-session-settings');
      assert.equal(await unifiedMcpToggle.isEnabled(), true, 'Unified Thread openbot-mcp toggle must be enabled');
      const unifiedBodyText = await page.evaluate(() => {
        return Array.from(document.querySelectorAll('#bot-right-pane > :not(.bot-pane-header)'))
          .filter(el => !el.hidden && !el.classList.contains('collapsed') && getComputedStyle(el).display !== 'none')
          .map(el => String(el.innerText || '').trim())
          .filter(Boolean)
          .join('\n');
      });
      assert.ok(unifiedBodyText.length > 0, 'Unified Thread session settings body must render controls');
    }),
  },
  {
    id: 'E4-T2-06',
    tier: 2,
    area: 'E4',
    title: 'Light and Dark theme contrast parity across Bot and Session right-pane tabs',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E4-T2-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      for (const theme of ['dark', 'light']) {
        await setAppTheme(ctx, theme);
        const colors = await page.evaluate(() => {
          const pane = document.querySelector('#bot-right-pane');
          const tab = document.querySelector('#bot-pane-tab-files');
          return {
            paneBg: getComputedStyle(pane).backgroundColor,
            tabColor: getComputedStyle(tab).color,
          };
        });
        assert.notEqual(colors.paneBg, 'rgba(0, 0, 0, 0)');
        assert.notEqual(colors.tabColor, colors.paneBg);
      }
    }),
  },

  // ======================== E5 Tier 1 (6) ========================
  {
    id: 'E5-T1-01',
    tier: 1,
    area: 'E5',
    title: 'Bound git worktree file tree renders project folder group, root, and files',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T1-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, { withGitRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const pane = page.locator(SELECTORS.botRightPane);
      const rootNode = pane.locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      await rootNode.locator(SELECTORS.treeFileItem).first().waitFor({ state: 'visible' });
      assert.match(await rootNode.innerText(), /README\.md/);
    }),
  },
  {
    id: 'E5-T1-02',
    tier: 1,
    area: 'E5',
    title: 'Live git changes (modified, staged, untracked) match unifiedWorkspaceWorktreeChanges',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T1-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, {
        withGitRepo: true,
        dirtyFiles: { 'src/tracked.js': 'export const value = 2;\n' },
        stagedFiles: { 'src/staged.js': 'export const staged = 2;\n' },
        untrackedFiles: { 'new-untracked.md': '# Untracked\n' },
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const st = await workspaceState(page);
      const changes = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceWorktreeChanges(input),
        { spaceId: 'personal', scopeRevision: st.scopeRevision, rootId: ws.created.roots.rootA.id }
      );
      assert.equal(changes.ok, true);
      assert.equal(changes.clean, false);
      assert.ok(changes.entries.some(e => e.path.endsWith('tracked.js') && e.unstaged));
      assert.ok(changes.entries.some(e => e.path.endsWith('staged.js') && e.staged));
      assert.ok(changes.entries.some(e => e.path.endsWith('new-untracked.md') && e.status === 'untracked'));
      await waitForPagePredicate(
        page,
        () => {
          const txt = document.querySelector('#bot-right-pane')?.innerText || '';
          return txt.includes('tracked.js') && txt.includes('staged.js') && txt.includes('new-untracked.md');
        },
        null,
        { label: 'git changes rendered in Session Files tab' }
      );
    }),
  },
  {
    id: 'E5-T1-03',
    tier: 1,
    area: 'E5',
    title: 'Clean git worktree state renders clean indicator with zero stale entries',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T1-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repoA } = await seedRightPaneFixture(ctx, {
        withGitRepo: true,
        dirtyFiles: { 'src/tracked.js': 'export const value = 99;\n' },
      });
      repoA.commitAll('clean everything');
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const st = await workspaceState(page);
      const changes = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceWorktreeChanges(input),
        { spaceId: 'personal', scopeRevision: st.scopeRevision, rootId: ws.created.roots.rootA.id }
      );
      assert.equal(changes.ok, true);
      assert.equal(changes.clean, true);
      assert.equal(changes.entries.length, 0);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      await rootNode.locator(SELECTORS.treeFileItem).first().waitFor({ state: 'visible', timeout: 10000 });
      assert.match(await rootNode.innerText(), /README\.md/);
      assert.equal(await page.locator('#bot-right-pane .ouw-tree-status.is-error').count(), 0);
      assert.equal(
        await page.locator('#bot-right-pane [data-ouw-git-status="modified"], #bot-right-pane [data-ouw-git-status="untracked"], #bot-right-pane [data-ouw-git-status="staged"]').count(),
        0,
        'Clean git worktree must show zero dirty git badges in #bot-right-pane'
      );
    }),
  },
  {
    id: 'E5-T1-04',
    tier: 1,
    area: 'E5',
    title: 'Opening a worktree file from Session 文件 tab shows preview and .ouw-back-button returns to Session',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T1-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, { withGitRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      const readmeRow = rootNode.locator(SELECTORS.treeFileItem).filter({ hasText: 'README.md' }).first();
      await readmeRow.waitFor({ state: 'visible' });
      await readmeRow.click();
      await page.locator(SELECTORS.ouwFileContent).waitFor({ state: 'visible' });
      assert.match(await page.locator(SELECTORS.ouwFileContent).innerText(), /Worktree Repo A/);
      await page.locator(SELECTORS.ouwBackButton).click();
      await page.locator(SELECTORS.ouwPageByRef('Thread:session-s1')).waitFor({ state: 'visible' });
    }),
  },
  {
    id: 'E5-T1-05',
    tier: 1,
    area: 'E5',
    title: 'Non-git bound directory renders file tree normally with neutral non-git state',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T1-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, { withGitRepo: false, withPlainFolder: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s2');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const st = await workspaceState(page);
      const changes = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceWorktreeChanges(input),
        { spaceId: 'personal', scopeRevision: st.scopeRevision, rootId: ws.created.roots.rootPlain.id }
      );
      assert.equal(changes.ok, true);
      assert.equal(changes.isGitRepo, false);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootPlain.id));
      await rootNode.waitFor({ state: 'visible' });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      assert.match(await rootNode.innerText(), /notes\.txt/);
    }),
  },
  {
    id: 'E5-T1-06',
    tier: 1,
    area: 'E5',
    title: 'Native CodexThread cwd matching authorized bound root renders tree and changes; unbound cwd fails closed',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T1-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { codexInfo } = await seedRightPaneFixture(ctx, {
        withGitRepo: true,
        withNativeCodex: true,
        dirtyFiles: { 'src/tracked.js': 'export const value = 3;\n' },
      });
      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      await openNativeCodexThread(page, codexInfo.nativeThreadId('native-bound'));
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      assert.match(await page.locator(SELECTORS.botRightPane).innerText(), /tracked\.js|Git 工程甲/);
      await openNativeCodexThread(page, codexInfo.nativeThreadId('native-unbound'));
      assert.doesNotMatch(await page.locator(SELECTORS.botRightPane).innerText(), /OUTSIDE_UNBOUND_DATA/);
    }),
  },

  // ======================== E5 Tier 2 (6) ========================
  {
    id: 'E5-T2-01',
    tier: 2,
    area: 'E5',
    title: 'File deleted on disk while Session 文件 tab is open reconciles cleanly',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T2-01', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repoA } = await seedRightPaneFixture(ctx, {
        withGitRepo: true,
        untrackedFiles: { 'temp-delete.txt': 'delete me\n' },
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('temp-delete.txt'),
        null,
        { label: 'temp-delete.txt initially visible in right pane' }
      );
      repoA.deleteFile('temp-delete.txt');
      const st = await workspaceState(page);
      const changes = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceWorktreeChanges(input),
        { spaceId: 'personal', scopeRevision: st.scopeRevision, rootId: ws.created.roots.rootA.id }
      );
      assert.equal(changes.ok, true);
      assert.equal(changes.entries.some(e => e.path.endsWith('temp-delete.txt')), false);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      if (await rootNode.count() > 0 && !(await rootNode.evaluate(n => n.open))) {
        await rootNode.locator(':scope > summary').click();
      }
      await waitForPagePredicate(
        page,
        () => !String(document.querySelector('#bot-right-pane')?.innerText || '').includes('temp-delete.txt'),
        null,
        { label: 'deleted file removed from #bot-right-pane DOM' }
      );
    }),
  },
  {
    id: 'E5-T2-02',
    tier: 2,
    area: 'E5',
    title: 'Bound worktree directory removed/replaced on disk renders unavailable error state cleanly',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T2-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws, repoA } = await seedRightPaneFixture(ctx, { withGitRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      fs.rmSync(repoA.worktreeDir, { recursive: true, force: true });
      const st = await workspaceState(page);
      const tree = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceFileTree(input),
        { spaceId: 'personal', scopeRevision: st.scopeRevision, rootId: ws.created.roots.rootA.id }
      );
      assert.equal(tree.ok, false);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      await page.locator(SELECTORS.botRightPane).locator(SELECTORS.treeStatusError).first().waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await rootNode.locator(SELECTORS.treeFileItem).count(), 0, 'Removed worktree must not render live file rows');
    }),
  },
  {
    id: 'E5-T2-03',
    tier: 2,
    area: 'E5',
    title: 'Symlink pointing outside worktree is marked unsupported and never leaks outside file',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T2-03', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, { withGitRepo: true, withSymlinkOutside: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const st = await workspaceState(page);
      const tree = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceFileTree(input),
        { spaceId: 'personal', scopeRevision: st.scopeRevision, rootId: ws.created.roots.rootA.id }
      );
      assert.equal(tree.ok, true);
      const sym = tree.items.find(it => it.name === 'escape-link.txt');
      assert.ok(sym && sym.kind === 'symlink', `Outside symlink must report kind="symlink", got ${JSON.stringify(sym)}`);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      await rootNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      const symDom = rootNode.locator(SELECTORS.treeUnsupportedItem).filter({ hasText: 'escape-link.txt' }).first();
      await symDom.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await symDom.isDisabled(), true, 'Outside symlink DOM item must render as disabled unsupported row');
      await symDom.click({ force: true });
      await settleFrames(page);
      assert.equal(await page.locator(SELECTORS.ouwFileContent).count(), 0, 'Clicking disabled symlink must not open file preview');
      const previewRes = await page.evaluate(
        input => window.grokbot.unifiedWorkspacePreview(input),
        {
          spaceId: 'personal',
          scopeRevision: st.scopeRevision,
          rootId: ws.created.roots.rootA.id,
          relativePath: sym.relativePath,
          ...(sym.fileId ? { fileId: sym.fileId } : {}),
        }
      );
      assert.equal(previewRes?.ok, false, `Previewing outside symlink must fail closed: ${JSON.stringify(previewRes)}`);
      assert.doesNotMatch(await page.locator('#chat-panel').innerText(), /OUTSIDE_SECRET_CONTENT/);
      assert.doesNotMatch(JSON.stringify(previewRes || {}), /OUTSIDE_SECRET_CONTENT/);
    }),
  },
  {
    id: 'E5-T2-04',
    tier: 2,
    area: 'E5',
    title: 'Unauthorized or unknown rootId passed to unifiedWorkspaceWorktreeChanges fails closed',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T2-04', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedRightPaneFixture(ctx, { withGitRepo: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const bad = await page.evaluate(
        input => window.grokbot.unifiedWorkspaceWorktreeChanges(input),
        { spaceId: 'personal', scopeRevision: st.scopeRevision, rootId: 'root-does-not-exist' }
      );
      assert.equal(bad.ok, false, 'Unknown rootId must fail closed');
    }),
  },
  {
    id: 'E5-T2-05',
    tier: 2,
    area: 'E5',
    title: 'Rapid cross-worktree switch with held IPC never leaks Repo A changes into Session S2',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T2-05', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, {
        withGitRepo: true,
        withPlainFolder: true,
        dirtyFiles: { 'src/tracked.js': 'export const value = 777;\n' },
      });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });
      await app.evaluate(({ ipcMain }, rootAId) => {
        const orig = ipcMain._invokeHandlers.get('unified-workspace:worktree-changes');
        globalThis.__origWtChanges = orig;
        globalThis.__releaseWtChanges = null;
        ipcMain._invokeHandlers.set('unified-workspace:worktree-changes', async (event, input) => {
          if (input?.rootId === rootAId) {
            await new Promise(resolve => { globalThis.__releaseWtChanges = resolve; });
          }
          return orig(event, input);
        });
      }, ws.created.roots.rootA.id);
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await until(
        () => app.evaluate(() => typeof globalThis.__releaseWtChanges === 'function'),
        'held worktree-changes IPC for rootA',
        10000
      );
      await openSessionThread(page, 'session-s2');
      await app.evaluate(({ ipcMain }) => {
        if (globalThis.__releaseWtChanges) globalThis.__releaseWtChanges();
        if (globalThis.__origWtChanges) ipcMain._invokeHandlers.set('unified-workspace:worktree-changes', globalThis.__origWtChanges);
      });
      await settleFrames(page);
      const rootPlainNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootPlain.id));
      await rootPlainNode.waitFor({ state: 'visible', timeout: 10000 });
      if (!(await rootPlainNode.evaluate(n => n.open))) await rootPlainNode.locator(':scope > summary').click();
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('notes.txt'),
        null,
        { label: 'Session S2 notes.txt rendered after held worktree-changes release' }
      );
      assert.doesNotMatch(await page.locator(SELECTORS.botRightPane).innerText(), /tracked\.js/);
    }),
  },
  {
    id: 'E5-T2-06',
    tier: 2,
    area: 'E5',
    title: 'CJK and space filenames truncate without horizontal overflow at 980x680',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E5-T2-06', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { ws } = await seedRightPaneFixture(ctx, {
        withGitRepo: true,
        withSpecialChars: true,
        untrackedFiles: { '测试 变更文件.ts': 'export const x = 1;\n' },
      });
      const { page } = await launch({ waitForPerspectiveBtn: true, width: 980, height: 680 });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const rootNode = page.locator(SELECTORS.botRightPane).locator(SELECTORS.projectFolderRoot(ws.created.roots.rootA.id));
      await rootNode.waitFor({ state: 'visible' });
      if (!(await rootNode.evaluate(n => n.open))) await rootNode.locator(':scope > summary').click();
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('测试 变更文件.ts'),
        null,
        { label: 'CJK filename 测试 变更文件.ts rendered in #bot-right-pane' }
      );
      const rects = await readLayoutRects(page);
      assert.ok(rects.scrollWidth <= rects.innerWidth + 1, 'CJK filenames must not cause horizontal overflow at 980x680');
    }),
  },
];

if (require.main === module) {
  runSpecCli({ specName: 'dual-perspective-right-pane', cases, root: ROOT }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { specName: 'right-pane', cases };
