#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  waitForPagePredicate,
  resizeIsolatedWindow,
  setAppTheme,
  captureScreenshot,
  waitForCliBridgeEndpoint,
  settleFrames,
  until,
} = require('./dual-perspective/harness');
const {
  makeBot,
  seedStoreAndConfig,
  createGitWorktreeRepo,
  seedUnifiedWorkspace,
  installFakeAgentShims,
  readFakeAgentLog,
  openDirectMcpClient,
} = require('./dual-perspective/fixtures');
const {
  SELECTORS,
  BOT_MODE_RIGHT_TABS,
  SESSION_MODE_RIGHT_TABS,
  readPerspectiveState,
  readLayoutRects,
  assertNonOverlappingColumns,
  pressPerspectiveShortcut,
  switchPerspectiveViaUI,
  locateMcpToggleInSessionSettings,
} = require('./dual-perspective/selectors');
const {
  selectBot,
  ensureSessionMode,
  ensureBotMode,
  openSessionThread,
  ensureRightPaneOpen,
  sendBotMessageAndWaitIdle,
  waitForThreadRunSettled,
  sendSessionThreadAndWait,
  withCaseEnvironment,
  runSpecCli,
  workspaceState,
} = require('./dual-perspective/runner-utils');

const ROOT = path.resolve(__dirname, '..');

async function seedFullSuiteFixture(ctx, serverInfo, {
  withRepoB = false,
  withSpaces = false,
  permissionDefaultMode = 'always',
} = {}) {
  installFakeAgentShims(ctx.binDir, { logPath: ctx.fakeLogPath, releaseDir: ctx.runDir });
  const bots = [
    makeBot('bot-a', '工程负责人 A', {
      harness: 'dsh',
      toolsEnabled: true,
      importedContexts: [{ id: 'ctx-a1', title: '架构上下文', text: '双视角约束' }],
    }),
    makeBot('bot-b', '协作 BOT B', { avatar: 'sprout', color: '#99cd45', harness: 'dsh', toolsEnabled: true }),
  ];
  const spaces = withSpaces ? [
    { id: 'space-1', name: '空间一', botIds: ['bot-a'], channels: [] },
    { id: 'space-2', name: '空间二', botIds: ['bot-b'], channels: [] },
  ] : [];
  seedStoreAndConfig(ctx.profile, {
    bots,
    activeId: 'bot-a',
    baseUrl: serverInfo ? serverInfo.baseUrl : 'http://127.0.0.1:9/v1',
    permissionDefaultMode,
    spaces,
  });

  const repoA = createGitWorktreeRepo(ctx.worktreesDir, {
    name: 'repo-a',
    initialFiles: { 'README.md': '# Repo A\n', 'src/tracked.js': 'export const a = 1;\n', 'src/staged.js': 'export const s = 1;\n' },
    dirtyFiles: { 'src/tracked.js': 'export const a = 2;\n' },
  });
  const repoB = withRepoB ? createGitWorktreeRepo(ctx.worktreesDir, {
    name: 'repo-b',
    initialFiles: { 'README.md': '# Repo B\n', 'src/b.js': 'export const b = 1;\n' },
  }) : null;
  const plainDir = path.join(ctx.worktreesDir, 'bot-plain-folder');
  fs.mkdirSync(plainDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(plainDir, 'bot-deliverable.md'), '# Bot Deliverable\n', { mode: 0o600 });

  const ws = await seedUnifiedWorkspace(ctx.profile, {
    bots,
    spaces,
    projects: [
      { key: 'projA', name: '工程甲' },
      ...(repoB ? [{ key: 'projB', name: '工程乙' }] : []),
    ],
    roots: [
      { key: 'rootA', dir: repoA.worktreeDir, projectKey: 'projA', ownerBotId: 'bot-a' },
      ...(repoB ? [{ key: 'rootB', dir: repoB.worktreeDir, projectKey: 'projB', ownerBotId: 'bot-b' }] : []),
      { key: 'rootBotPlain', dir: plainDir, ownerBotId: 'bot-a' },
    ],
    tasks: [
      { key: 'taskA', ownerBotId: 'bot-a', goal: '双视角工作流任务', projectKey: 'projA' },
      ...(repoB ? [{ key: 'taskB', ownerBotId: 'bot-b', goal: '并行工程任务 B', projectKey: 'projB' }] : []),
    ],
    threads: [
      { id: 'session-s1', title: 'Session S1', botId: 'bot-a', participatingBotId: 'bot-b', taskKey: 'taskA', projectKey: 'projA', executionChoice: 'agent:opencode', openbotMcpEnabled: true },
      ...(repoB ? [{ id: 'session-s2', title: 'Session S2', botId: 'bot-b', taskKey: 'taskB', projectKey: 'projB', executionChoice: 'agent:opencode', openbotMcpEnabled: false }] : []),
      { id: 'session-kimi', title: 'Kimi Session', botId: 'bot-a', taskKey: 'taskA', projectKey: 'projA', executionChoice: 'agent:kimi', transport: 'cli', openbotMcpEnabled: false },
    ],
    preferences: {
      codexHistoryEnabled: false,
      agentHistoryEnabled: false,
      experimentalMainPerspective: 'bots',
    },
  });

  return { bots, repoA, repoB, plainDir, ws };
}

async function runPairwiseMatrixCell(ctx, server, serverInfo, launch, cell) {
  await seedFullSuiteFixture(ctx, serverInfo, { withSpaces: false });
  const { page } = await launch({ waitForPerspectiveBtn: true, width: cell.width, height: cell.height });

  await setAppTheme(ctx, cell.theme);

  let createdSpaceId = '';
  let activeSessionThreadId = 'session-s1';
  if (cell.space === 'team_space') {
    const spaceRes = await page.evaluate(cid => window.grokbot.orgWorkspaceCreate({
      name: '矩阵团队空间',
      leaderBotId: 'bot-a',
      memberBotIds: ['bot-a', 'bot-b'],
      requestId: `${cid}-space`,
    }), cell.id);
    assert.ok(
      spaceRes && Array.isArray(spaceRes.spaces) && spaceRes.spaces.some(s => s.name === '矩阵团队空间'),
      `orgWorkspaceCreate failed: ${JSON.stringify(spaceRes)}`
    );
    const spaceId = spaceRes.spaces.find(s => s.name === '矩阵团队空间')?.id || spaceRes.spaces?.[0]?.id;
    assert.ok(spaceId, `Missing created spaceId: ${JSON.stringify(spaceRes)}`);
    createdSpaceId = spaceId;
    await page.locator('#btn-more').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('#btn-more').click();
    await page.locator('#more-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('#btn-space-mode').click();
    await page.locator('#space-mode-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator(`[data-space-mode-select="${spaceId}"]`).click();
    await waitForPagePredicate(page, () => document.body.dataset.botMode === 'space', null, { label: 'team_space mode active' });
    if (cell.perspective === 'Session') {
      const spaceWs = await workspaceState(page, createdSpaceId);
      const spaceBotRef = spaceWs.bots?.[0] ? { type: 'BotInstanceRef', id: spaceWs.bots[0].id } : null;
      const projRes = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: createdSpaceId,
        scopeRevision: spaceWs.scopeRevision,
        operationId: `${cell.id}-space-proj`,
        action: 'createProject',
        name: '团队空间工程',
      });
      assert.equal(projRes?.ok, true, `team_space createProject failed: ${JSON.stringify(projRes)}`);
      const spaceWs2 = await workspaceState(page, createdSpaceId);
      const taskRes = spaceBotRef ? await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: createdSpaceId,
        scopeRevision: spaceWs2.scopeRevision,
        operationId: `${cell.id}-space-task`,
        action: 'createTask',
        ownerBotRef: spaceBotRef,
        goal: '团队空间矩阵任务',
        primaryProjectId: projRes.entity.id,
      }) : null;
      assert.equal(taskRes?.ok, true, `team_space createTask failed: ${JSON.stringify(taskRes)}`);
      const spaceWs3 = await workspaceState(page, createdSpaceId);
      const threadRes = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: createdSpaceId,
        scopeRevision: spaceWs3.scopeRevision,
        operationId: `${cell.id}-space-thread`,
        action: 'createThread',
        title: 'Team Space Session',
        primaryProjectId: projRes.entity.id,
        ...(taskRes?.entity?.id ? { taskId: taskRes.entity.id } : {}),
        ...(spaceBotRef ? { participatingBotRef: spaceBotRef } : {}),
        executionChoice: 'agent:opencode',
      });
      assert.equal(threadRes?.ok, true, `team_space createThread failed: ${JSON.stringify(threadRes)}`);
      activeSessionThreadId = threadRes.entity.id;
    }
  }

  let holdReleasePromise = null;
  if (cell.runState === 'streaming_background') {
    await page.locator(SELECTORS.chatInput).fill('[HOLD_REQUEST] MATRIX_STREAM');
    await page.locator(SELECTORS.btnSend).click();
    await server.waitForHeldCount(1);
    holdReleasePromise = true;
  }

  const expectedView = cell.perspective === 'Session' ? 'projects' : 'bots';
  if (cell.trigger === 'Cmd_or_Ctrl_Shift_M') {
    await pressPerspectiveShortcut(page);
    if (expectedView === 'bots') await pressPerspectiveShortcut(page);
  } else {
    await switchPerspectiveViaUI(page, expectedView);
  }

  await waitForPagePredicate(page, v => document.body.dataset.ouwView === v, expectedView, { label: `matrix view ${expectedView}` });

  if (cell.space === 'team_space' && expectedView === 'bots') {
    assert.equal(await page.evaluate(() => document.body.dataset.botMode), 'space');
  }

  if (cell.perspective === 'Session') {
    if (cell.space === 'team_space') {
      assert.equal(
        await page.locator(SELECTORS.ouwTaskThreadRow('session-s1')).count(),
        0,
        'Personal space session-s1 must not cross-leak into team_space Session list'
      );
    }
    await openSessionThread(page, activeSessionThreadId);
  }

  if (cell.rightPane === 'collapsed') {
    if (await page.locator(SELECTORS.botRightPane).isVisible().catch(() => false)) {
      await page.locator(SELECTORS.botPaneClose).click();
      await page.locator(SELECTORS.botRightPane).waitFor({ state: 'hidden' });
    }
  } else {
    const tabMap = {
      files: SELECTORS.botPaneTabFiles,
      sessions: SELECTORS.botPaneTabSessions,
      'session-bots': SELECTORS.botPaneTabSessionBots,
      profile: SELECTORS.botPaneTabProfile,
      'session-settings': SELECTORS.botPaneTabSessionSettings,
    };
    await ensureRightPaneOpen(page, tabMap[cell.rightPane]);
  }

  const st = await readPerspectiveState(page);
  assert.equal(st.ouwView, expectedView);
  const darkMatches = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
  assert.equal(darkMatches, cell.theme === 'dark');

  if (cell.rightPane !== 'collapsed') {
    const expectedIds = expectedView === 'bots'
      ? (cell.space === 'team_space' ? BOT_MODE_RIGHT_TABS.filter(id => id !== 'bot-pane-tab-dsh') : BOT_MODE_RIGHT_TABS)
      : SESSION_MODE_RIGHT_TABS;
    assert.deepEqual(st.visibleTabs.map(t => t.id), expectedIds);
  }
  assertNonOverlappingColumns(await readLayoutRects(page), { allowRightOverlayBelowWidth: 1000 });

  if (holdReleasePromise) {
    server.releaseAll('MATRIX_DONE');
    await page.waitForTimeout(250);
  }
}

const MATRIX_CELLS = [
  { id: 'T3-01', perspective: 'Bot', theme: 'light', width: 980, height: 680, rightPane: 'collapsed', runState: 'idle', space: 'personal', trigger: 'UI_toggle_click' },
  { id: 'T3-02', perspective: 'Session', theme: 'dark', width: 980, height: 680, rightPane: 'files', runState: 'streaming_background', space: 'personal', trigger: 'Cmd_or_Ctrl_Shift_M' },
  { id: 'T3-03', perspective: 'Bot', theme: 'dark', width: 1280, height: 800, rightPane: 'sessions', runState: 'idle', space: 'team_space', trigger: 'Cmd_or_Ctrl_Shift_M' },
  { id: 'T3-04', perspective: 'Session', theme: 'light', width: 1280, height: 800, rightPane: 'session-bots', runState: 'streaming_background', space: 'personal', trigger: 'UI_toggle_click' },
  { id: 'T3-05', perspective: 'Bot', theme: 'light', width: 1440, height: 900, rightPane: 'files', runState: 'streaming_background', space: 'personal', trigger: 'Cmd_or_Ctrl_Shift_M' },
  { id: 'T3-06', perspective: 'Session', theme: 'dark', width: 1440, height: 900, rightPane: 'session-settings', runState: 'idle', space: 'team_space', trigger: 'UI_toggle_click' },
  { id: 'T3-07', perspective: 'Bot', theme: 'dark', width: 1440, height: 900, rightPane: 'profile', runState: 'streaming_background', space: 'personal', trigger: 'UI_toggle_click' },
];

const cases = [
  // ======================== Tier 3: Pairwise Matrix (12) ========================
  ...MATRIX_CELLS.map(cell => ({
    id: cell.id,
    tier: 3,
    area: 'T3',
    title: `Pairwise ${cell.perspective} x ${cell.theme} x ${cell.width}x${cell.height} x ${cell.rightPane} x ${cell.runState}`,
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: cell.id, appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await runPairwiseMatrixCell(ctx, server, serverInfo, launch, cell);
      return cell;
    }),
  })),
  {
    id: 'T3-08',
    tier: 3,
    area: 'T3',
    title: 'R1 Mode Switch x R2 Live Session Bot Tab background receipt projection',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T3-08', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      await ensureBotMode(page);
      await page.locator(SELECTORS.chatInput).fill('PRESERVE_BOT_DRAFT_T3_08');
      const reqId = crypto.randomUUID();
      const st = await workspaceState(page);
      await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 't3-08-bg-subagent',
        action: 'sendThread',
        threadId: 'session-s1',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="BG_PROJ_TASK"]`,
      });
      await ensureSessionMode(page);
      await waitForPagePredicate(page, () => /已完成/.test(document.querySelector('#bot-right-pane')?.innerText || ''), null, { label: 'live receipt rendered after switch back' });
      await ensureBotMode(page);
      assert.equal(await page.locator(SELECTORS.chatInput).inputValue(), 'PRESERVE_BOT_DRAFT_T3_08');
    }),
  },
  {
    id: 'T3-09',
    tier: 3,
    area: 'T3',
    title: 'local_agent_run Worktree Lock (UW_WORKTREE_BUSY) x Session 文件 Tab live git changes',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T3-09', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await waitForPagePredicate(page, () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('tracked.js'), null, { label: 'git dirty file visible' });
      const st = await workspaceState(page);
      const holdPromise = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 't3-09-hold',
        action: 'sendThread',
        threadId: 'session-s1',
        text: '[HOLD_WORKTREE] hold',
      });
      await until(
        () => fs.readdirSync(ctx.runDir).some(name => name.startsWith('holding-')),
        'opencode holding rootA in T3-09',
        15000
      );
      await ensureBotMode(page);
      await sendBotMessageAndWaitIdle(
        page,
        `[CALL_LOCAL_AGENT agentId="codex" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${crypto.randomUUID()}" prompt="CONFLICT"]`,
        { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 20000 }
      );
      assert.match(await page.locator(SELECTORS.messages).innerText(), /UW_WORKTREE_BUSY|工作目录有正在执行或结果未知的任务/);
      fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
      const holdCmd = await holdPromise;
      assert.equal(holdCmd.ok, true);
      await waitForThreadRunSettled(page, { threadId: 'session-s1', runId: holdCmd.runId });
    }),
  },
  {
    id: 'T3-10',
    tier: 3,
    area: 'T3',
    title: 'openbot-mcp Toggle (false -> true -> false) x Warm ACP Session Continuity across token rotation',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T3-10', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedFullSuiteFixture(ctx, serverInfo, { withRepoB: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const setMcp = async enabled => {
        const st = await workspaceState(page);
        const r = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
          spaceId: 'personal',
          scopeRevision: st.scopeRevision,
          operationId: `t3-10-mcp-${enabled}-${Date.now()}`,
          action: 'setThreadMcpEnabled',
          threadId: 'session-s2',
          enabled,
        });
        assert.equal(r.ok, true);
      };
      const sendTurn = async n => {
        const res = await sendSessionThreadAndWait(page, {
          threadId: 'session-s2',
          operationId: `t3-10-turn-${n}`,
          text: `TOGGLE_TURN_${n}`,
        });
        assert.equal(res.cmd.ok, true);
      };
      await sendTurn(1); // false
      await setMcp(true);
      await sendTurn(2); // true (token A)
      await sendTurn(3); // true (token B)
      await setMcp(false);
      await sendTurn(4); // false
      const logEvts = readFakeAgentLog(ctx.fakeLogPath);
      const sessEvts = logEvts.filter(e => e.event === 'session-new' || e.event === 'session-load');
      const promptEvts = logEvts.filter(e => e.event === 'session-prompt');
      assert.ok(sessEvts.length >= 3, `Expected >= 3 session-new|session-load events, got ${sessEvts.length}`);
      assert.equal(sessEvts[0].mcpServerNames.includes('openbot_mcp'), false);
      assert.equal(sessEvts[1].mcpServerNames.includes('openbot_mcp'), true);
      assert.equal(sessEvts[2].mcpServerNames.includes('openbot_mcp'), true);
      assert.equal(sessEvts[1].sessionId, sessEvts[2].sessionId);
      assert.notEqual(sessEvts[1].openbotMcpEnv.OPENBOT_DELEGATION_TOKEN, sessEvts[2].openbotMcpEnv.OPENBOT_DELEGATION_TOKEN);
      const turn4Prompt = promptEvts.find(e => String(e.text || '').includes('TOGGLE_TURN_4'));
      assert.ok(turn4Prompt, 'Expected Turn 4 session-prompt event');
      assert.equal(turn4Prompt.sessionId, sessEvts[0].sessionId, 'Turn 4 (mcp=false) must reuse warm Turn 1 sessionId');
    }),
  },
  {
    id: 'T3-11',
    tier: 3,
    area: 'T3',
    title: 'Persisted delegationChain x App Restart x CliBridge Subagent Receipts',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T3-11', appPath }, async ({ ctx, serverInfo, launch, close }) => {
      await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      await sendSessionThreadAndWait(page, {
        threadId: 'session-s1',
        operationId: 't3-11-pre-restart',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="PRE_RESTART_RECEIPT"]`,
      });
      await until(async () => {
        const st = await workspaceState(page);
        const sub = await page.evaluate(
          input => window.grokbot.readSessionSubagents(input),
          { spaceId: 'personal', scopeRevision: st.scopeRevision, threadId: 'session-s1' }
        );
        return (sub?.subagentTasks || []).some(t => t.requestId === reqId && t.status === 'completed');
      }, 'subagent receipt completed before restart', 15000);
      await close();

      const relaunched = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(relaunched.page, 'session-s1');
      await ensureRightPaneOpen(relaunched.page, SELECTORS.botPaneTabSessionBots);
      await waitForPagePredicate(relaunched.page, () => /已完成/.test(document.querySelector('#bot-right-pane')?.innerText || ''), null, { label: 'receipt preserved after restart' });
    }),
  },
  {
    id: 'T3-12',
    tier: 3,
    area: 'T3',
    title: 'Concurrent Multi-Worktree (rootA + rootB) + Text-Only openbot_dispatch vs 2nd Writer on rootA',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T3-12', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedFullSuiteFixture(ctx, serverInfo, { withRepoB: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const holdA = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 't3-12-holdA',
        action: 'sendThread',
        threadId: 'session-s1',
        text: '[HOLD_WORKTREE] hold rootA',
      });
      await until(
        () => fs.readdirSync(ctx.runDir).some(name => name.startsWith('holding-')),
        'opencode holding rootA in T3-12',
        15000
      );
      const runB = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 't3-12-runB',
        action: 'sendThread',
        threadId: 'session-s2',
        text: 'WORK_ON_ROOT_B',
      });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      try {
        const textDispatch = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: crypto.randomUUID(), text: 'PARALLEL_TEXT_ONLY' });
        assert.ok(['queued', 'running', 'completed'].includes(textDispatch.data.task.status));
        const resB = await runB;
        assert.equal(resB.ok, true);
        await waitForThreadRunSettled(page, { threadId: 'session-s2', runId: resB.runId });
        await sendBotMessageAndWaitIdle(
          page,
          `[CALL_LOCAL_AGENT agentId="codex" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${crypto.randomUUID()}" prompt="SECOND_WRITER_A"]`,
          { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 20000 }
        );
        assert.match(await page.locator(SELECTORS.messages).innerText(), /UW_WORKTREE_BUSY|工作目录有正在执行或结果未知的任务/);
      } finally {
        try {
          fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
          const holdCmd = await holdA;
          if (holdCmd?.runId) {
            await waitForThreadRunSettled(page, { threadId: 'session-s1', runId: holdCmd.runId });
          }
        } finally {
          await mcp.close();
        }
      }
    }),
  },

  // ======================== Tier 4: Real-World Scenarios (10) ========================
  {
    id: 'R1-S1',
    tier: 4,
    area: 'T4-R1',
    title: 'Full Dual-Mode Workday Loop (streaming + drafts + contexts + right-pane tabs)',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'R1-S1', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await selectBot(page, 'bot-b');
      await page.locator(SELECTORS.chatInput).fill('Bot B multi-line\ndraft with selection');
      await page.locator(SELECTORS.chatInput).evaluate(el => el.setSelectionRange(4, 15, 'backward'));
      await selectBot(page, 'bot-a');
      assert.equal(await page.locator(SELECTORS.composerCtxChip).count(), 1);
      await page.locator(SELECTORS.chatInput).fill('[HOLD_REQUEST] WORKDAY_STREAM');
      await page.locator(SELECTORS.btnSend).click();
      await server.waitForHeldCount(1);

      await pressPerspectiveShortcut(page);
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      const sesInput = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first();
      await sesInput.fill('Session S1 workday draft');
      await sesInput.evaluate(el => el.setSelectionRange(0, 7));

      server.releaseAll('WORKDAY_BOT_A_FINISHED');
      await pressPerspectiveShortcut(page);
      await waitForPagePredicate(page, () => String(document.querySelector('#messages')?.innerText || '').includes('WORKDAY_BOT_A_FINISHED'), null, { label: 'Bot A finished in background' });
      await selectBot(page, 'bot-b');
      const bDraft = await page.locator(SELECTORS.chatInput).evaluate(el => ({ value: el.value, start: el.selectionStart, end: el.selectionEnd, dir: el.selectionDirection }));
      assert.equal(bDraft.value, 'Bot B multi-line\ndraft with selection');
      assert.equal(bDraft.start, 4);
      assert.equal(bDraft.end, 15);
      await pressPerspectiveShortcut(page);
      assert.equal(await sesInput.inputValue(), 'Session S1 workday draft');
    }),
  },
  {
    id: 'R1-S2',
    tier: 4,
    area: 'T4-R1',
    title: 'Git Worktree Live Lifecycle & File Collaboration Isolation',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'R1-S2', appPath, withServer: false }, async ({ ctx, launch }) => {
      const { repoA, ws } = await seedFullSuiteFixture(ctx, null);
      repoA.stageFile('src/staged.js', 'export const s = 99;\n');
      repoA.createUntracked('temp-lifecycle.md', '# New Untracked\n');
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await waitForPagePredicate(
        page,
        () => {
          const t = document.querySelector('#bot-right-pane')?.innerText || '';
          return t.includes('tracked.js') && t.includes('staged.js') && t.includes('temp-lifecycle.md');
        },
        null,
        { label: 'all 3 git entries visible' }
      );
      await ensureBotMode(page);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      assert.doesNotMatch(await page.locator(SELECTORS.botRightPane).innerText(), /temp-lifecycle\.md/);
      repoA.deleteFile('temp-lifecycle.md');
      await ensureSessionMode(page);
      const st = await workspaceState(page);
      const changes = await page.evaluate(input => window.grokbot.unifiedWorkspaceWorktreeChanges(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        rootId: ws.created.roots.rootA.id,
      });
      assert.equal(changes.entries.some(e => e.path.endsWith('temp-lifecycle.md')), false);
    }),
  },
  {
    id: 'R1-S3',
    tier: 4,
    area: 'T4-R1',
    title: 'Modal / IME / Key-Repeat / Rapid-Toggle Stress',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'R1-S3', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedFullSuiteFixture(ctx, null);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const chatInput = page.locator(SELECTORS.chatInput);
      await chatInput.focus();
      await chatInput.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' })));
      await pressPerspectiveShortcut(page);
      assert.equal((await readPerspectiveState(page)).ouwView, 'bots');
      await chatInput.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' })));
      await page.locator(SELECTORS.btnSettings).click();
      await page.locator(SELECTORS.setMask).waitFor({ state: 'visible' });
      await pressPerspectiveShortcut(page);
      assert.equal((await readPerspectiveState(page)).ouwView, 'bots');
      await page.locator(SELECTORS.setClose).click();
      for (let i = 0; i < 10; i++) await pressPerspectiveShortcut(page);
      await settleFrames(page);
      const st = await readPerspectiveState(page);
      assert.ok(st.ouwView === 'bots' || st.ouwView === 'projects');
    }),
  },
  {
    id: 'R1-S4',
    tier: 4,
    area: 'T4-R1',
    title: 'Cross-Space & Held-IPC Race Guard',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'R1-S4', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedFullSuiteFixture(ctx, null, { withSpaces: true });
      const { app, page } = await launch({ waitForPerspectiveBtn: true });
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
      await app.evaluate(({ ipcMain }) => {
        const orig = ipcMain._invokeHandlers.get('unified-workspace:detail');
        globalThis.__origR1S4Detail = orig;
        globalThis.__releaseR1S4Detail = null;
        ipcMain._invokeHandlers.set('unified-workspace:detail', async (event, input) => {
          if (input?.spaceId === 'personal' && input?.ref?.type === 'BotInstanceRef') {
            await new Promise(resolve => { globalThis.__releaseR1S4Detail = resolve; });
          }
          return orig(event, input);
        });
      });
      await openSessionThread(page, 'session-s1');
      await app.evaluate(({ ipcMain }) => {
        if (globalThis.__releaseR1S4Detail) globalThis.__releaseR1S4Detail();
        if (globalThis.__origR1S4Detail) ipcMain._invokeHandlers.set('unified-workspace:detail', globalThis.__origR1S4Detail);
      });
      await settleFrames(page);
      const st = await readPerspectiveState(page);
      assert.equal(st.ouwView, 'projects');
      assert.equal(st.chatViewVisible, false);
    }),
  },
  {
    id: 'R1-S5',
    tier: 4,
    area: 'T4-R1',
    title: 'Multi-Viewport (980/1280/1440) & Light/Dark Visual Acceptance Audit',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'R1-S5', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedFullSuiteFixture(ctx, null);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      for (const theme of ['light', 'dark']) {
        await setAppTheme(ctx, theme);
        for (const [w, h] of [[980, 680], [1280, 800], [1440, 900]]) {
          await resizeIsolatedWindow(ctx, w, h);
          await ensureBotMode(page);
          await ensureRightPaneOpen(page, SELECTORS.botPaneTabFiles);
          assertNonOverlappingColumns(await readLayoutRects(page), { allowRightOverlayBelowWidth: 1000 });
          await captureScreenshot(ctx, `r1-s5-bot-${theme}-${w}x${h}`);
          await openSessionThread(page, 'session-s1');
          await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
          assertNonOverlappingColumns(await readLayoutRects(page), { allowRightOverlayBelowWidth: 1000 });
          await captureScreenshot(ctx, `r1-s5-session-${theme}-${w}x${h}`);
        }
      }
      assert.equal(ctx.screenshots.length, 12);
    }),
  },
  {
    id: 'T4-S1',
    tier: 4,
    area: 'T4-R2',
    title: 'Full Bidirectional Round-Trip: Bot -> ACP Session -> openbot_dispatch -> Live Bot Tab -> Return to Bot',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T4-S1', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const innerReqId = crypto.randomUUID();
      const outerReqId = crypto.randomUUID();
      const prompt = `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${outerReqId}" prompt="[MCP_DISPATCH bot=\\"bot-b\\" requestId=\\"${innerReqId}\\" text=\\"VERIFY_DIFF\\"]"]`;
      await sendBotMessageAndWaitIdle(page, prompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 30000 });
      await ensureSessionMode(page);
      const st = await workspaceState(page);
      const childThread = st.threads.find(t => t.id !== 'session-s1' && t.id !== 'session-kimi' && t.kind === 'task' && t.directDelegation === true && Boolean(t.executionBinding));
      assert.ok(childThread, `Expected newly delegated child Thread in workspaceState: ${JSON.stringify(st.threads.map(t => t.id))}`);
      await openSessionThread(page, childThread.id);
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const card = page.locator(SELECTORS.anySubagentTaskCard).first();
      await card.waitFor({ state: 'visible', timeout: 15000 });
      await waitForPagePredicate(
        page,
        () => /已完成/.test(document.querySelector('#bot-right-pane')?.innerText || ''),
        null,
        { label: 'T4-S1 subagent done' }
      );
      await card.locator('summary').press('Enter');
      await waitForPagePredicate(page, () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('BOT_REPLY:VERIFY_DIFF'), null, { label: 'VERIFY_DIFF visible in Session Bot tab' });
      await ensureBotMode(page);
      assert.match(await page.locator(SELECTORS.messages).innerText(), /LOOP_TOOL_DONE:/);
    }),
  },
  {
    id: 'T4-S2',
    tier: 4,
    area: 'T4-R2',
    title: 'Bidirectional Cycle & Depth Guard Under Real UI + Multi-Hop Orchestration',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T4-S2', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const cycReqId = crypto.randomUUID();
      await sendBotMessageAndWaitIdle(
        page,
        `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${crypto.randomUUID()}" prompt="[MCP_DISPATCH bot=\\"bot-a\\" requestId=\\"${cycReqId}\\" text=\\"CYCLE\\"]"]`,
        { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 }
      );
      const okReqId = crypto.randomUUID();
      await sendBotMessageAndWaitIdle(
        page,
        `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${crypto.randomUUID()}" prompt="[MCP_DISPATCH bot=\\"bot-b\\" requestId=\\"${okReqId}\\" text=\\"VALID_DEPTH_3\\"]"]`,
        { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 }
      );
      const mcpCalls = await until(() => {
        const list = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'mcp-calls');
        return list.length >= 2 ? list : null;
      }, 'T4-S2 2 mcp-calls', 20000);
      const cycEvt = mcpCalls.find(e => JSON.stringify(e.results).includes('DELEGATION_CYCLE_FORBIDDEN') || JSON.stringify(e.results).includes('检测到委派环路'));
      const okEvt = mcpCalls.find(e => JSON.stringify(e.results).includes(okReqId));
      assert.ok(cycEvt, `Expected DELEGATION_CYCLE_FORBIDDEN in mcpCalls: ${JSON.stringify(mcpCalls)}`);
      assert.ok(okEvt, `Expected valid depth-3 dispatch (${okReqId}) in mcpCalls: ${JSON.stringify(mcpCalls)}`);
      assert.doesNotMatch(JSON.stringify(okEvt.results), /DELEGATION_/);
    }),
  },
  {
    id: 'T4-S3',
    tier: 4,
    area: 'T4-R2',
    title: 'Cross-Restart delegationChain & Revoked Token Replay End-to-End',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T4-S3', appPath }, async ({ ctx, serverInfo, launch, close }) => {
      await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await sendSessionThreadAndWait(page, {
        threadId: 'session-s1',
        operationId: 't4-s3-turn1',
        text: 'CAPTURE_TOKEN_FOR_REPLAY',
      });
      const oldToken = readFakeAgentLog(ctx.fakeLogPath).find(e => e.openbotMcpEnv?.OPENBOT_DELEGATION_TOKEN)?.openbotMcpEnv?.OPENBOT_DELEGATION_TOKEN;
      assert.ok(oldToken);
      await close();

      const relaunch = await launch({ waitForPerspectiveBtn: true });
      const { url: epUrl, token: tok } = await waitForCliBridgeEndpoint(ctx.profile, { expectedPid: relaunch.identity.pid });
      assert.ok(epUrl, 'cli-bridge endpoint missing url/port after restart');
      const replay = await new Promise((resolve, reject) => {
        const u = new URL(`${epUrl}/v1/tasks`);
        const req = http.request({
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'X-OpenBot-Delegation-Token': oldToken, 'Content-Type': 'application/json' },
        }, res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('error', reject);
        req.write(JSON.stringify({ bot: 'bot-b', text: 'OLD_TOKEN_REPLAY', requestId: crypto.randomUUID() }));
        req.end();
      });
      assert.equal(replay.status, 403);
      assert.equal(replay.body?.code ?? replay.body?.error?.code, 'DELEGATION_TOKEN_INVALID');
    }),
  },
  {
    id: 'T4-S4',
    tier: 4,
    area: 'T4-R2',
    title: 'Worktree Write Conflict + Live Subagent Cancel + AGENT_MCP_UNSUPPORTED',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T4-S4', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      const { ws } = await seedFullSuiteFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const holdPromise = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 't4-s4-hold',
        action: 'sendThread',
        threadId: 'session-s1',
        text: '[HOLD_WORKTREE] hold rootA',
      });
      await until(
        () => fs.readdirSync(ctx.runDir).some(name => name.startsWith('holding-')),
        'opencode holding rootA in T4-S4',
        15000
      );
      await sendBotMessageAndWaitIdle(
        page,
        `[CALL_LOCAL_AGENT agentId="codex" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${crypto.randomUUID()}" prompt="BLOCKED_BY_HOLD"]`,
        { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 20000 }
      );
      assert.match(await page.locator(SELECTORS.messages).innerText(), /UW_WORKTREE_BUSY|工作目录有正在执行或结果未知的任务/);
      fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
      const holdCmd = await holdPromise;
      assert.equal(holdCmd.ok, true);
      await waitForThreadRunSettled(page, { threadId: 'session-s1', runId: holdCmd.runId });

      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const reqId = crypto.randomUUID();
      const slowPromise = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: (await workspaceState(page)).scopeRevision,
        operationId: 't4-s4-slow',
        action: 'sendThread',
        threadId: 'session-s1',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="[SLOW_BOT] CANCEL_T4"]`,
      });
      const card = page.locator(SELECTORS.botRightPane).locator(SELECTORS.anySubagentTaskCard).first();
      await card.waitFor({ state: 'visible', timeout: 15000 });
      await card.getByRole('button', { name: /取消|Cancel/ }).click();
      await waitForPagePredicate(page, () => /已取消/.test(document.querySelector('#bot-right-pane')?.innerText || ''), null, { label: 'canceled in T4-S4' });
      server.releaseAll();
      const slowCmd = await slowPromise;
      assert.equal(slowCmd.ok, true);
      await waitForThreadRunSettled(page, { threadId: 'session-s1', runId: slowCmd.runId });

      const kimiFail = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: (await workspaceState(page)).scopeRevision,
        operationId: 't4-s4-kimi-mcp',
        action: 'setThreadMcpEnabled',
        threadId: 'session-kimi',
        enabled: true,
      });
      assert.equal(kimiFail.ok, false);
      assert.equal(kimiFail.code, 'AGENT_MCP_UNSUPPORTED');
    }),
  },
  {
    id: 'T4-S5',
    tier: 4,
    area: 'T4-R2',
    title: 'Dual-Target Packaged Candidate .app Parity & Full Bidirectional Check',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'T4-S5', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedFullSuiteFixture(ctx, serverInfo);
      const { identity, page } = await launch({ waitForPerspectiveBtn: true });
      assert.equal(identity.windowFocused, false, 'OPENBOT_NO_FOREGROUND=1 parity');
      assert.equal(identity.packaged, Boolean(ctx.target.packaged));
      await openSessionThread(page, 'session-s1');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const reqId = crypto.randomUUID();
      await sendSessionThreadAndWait(page, {
        threadId: 'session-s1',
        operationId: 't4-s5-dispatch',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="PARITY_CHECK"]`,
      });
      if (ctx.target.packaged) {
        const startEvt = readFakeAgentLog(ctx.fakeLogPath).find(e => e.openbotMcpCommand || e.openbotMcpArgs);
        assert.ok(startEvt);
        const joined = [startEvt.openbotMcpCommand, ...(startEvt.openbotMcpArgs || [])].join(' ');
        assert.match(joined, /app\.asar\.unpacked\/bin\/openbot-mcp/);
      }
      await waitForPagePredicate(page, () => /已完成/.test(document.querySelector('#bot-right-pane')?.innerText || ''), null, { label: 'parity receipt done' });
      await ensureBotMode(page);
      assert.equal((await readPerspectiveState(page)).chatViewVisible, true);
    }),
  },
];

if (require.main === module) {
  runSpecCli({ specName: 'dual-perspective-matrix-scenarios', cases, root: ROOT }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { specName: 'matrix-scenarios', cases };
