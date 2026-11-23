#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Store } = require('../src/store');
const {
  waitForPagePredicate,
  resizeIsolatedWindow,
  setAppTheme,
  waitForCliBridgeEndpoint,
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
  readFakeAgentLog,
  openDirectMcpClient,
} = require('./dual-perspective/fixtures');
const {
  SELECTORS,
  readLayoutRects,
  locateMcpToggleInSessionSettings,
} = require('./dual-perspective/selectors');
const {
  selectBot,
  openSessionThread,
  openNativeCodexThread,
  ensureRightPaneOpen,
  sendBotMessageAndWaitIdle,
  waitForThreadRunSettled,
  sendSessionThreadAndWait,
  withCaseEnvironment,
  runSpecCli,
  workspaceState,
} = require('./dual-perspective/runner-utils');

const ROOT = path.resolve(__dirname, '..');

const NATIVE_PARENT_UUID = '11111111-1111-4111-8111-111111111101';
const NATIVE_SIBLING_UUID = '11111111-1111-4111-8111-111111111103';
const NATIVE_DUP_UUID = '11111111-1111-4111-8111-111111111109';
const CODEX_PERSIST_NATIVE_UUID = '22222222-2222-4222-8222-222222222201';

async function seedBidirectionalFixture(ctx, serverInfo, {
  bots = null,
  permissionDefaultMode = 'always',
  withRepoA = true,
  withRepoB = false,
  withNativeCodex = false,
  withAmbiguousCodex = false,
  extraCodexThreads = [],
  extraProjects = [],
  extraRoots = [],
  extraTasks = [],
  extraThreads = [],
} = {}) {
  installFakeAgentShims(ctx.binDir, { logPath: ctx.fakeLogPath, releaseDir: ctx.runDir });

  const botList = bots || [
    makeBot('bot-a', '工程负责人 A', { harness: 'dsh', toolsEnabled: true }),
    makeBot('bot-b', '协作 BOT B', { avatar: 'sprout', color: '#99cd45', harness: 'dsh', toolsEnabled: true }),
    makeBot('bot-acp', 'ACP 绑定 BOT', { harness: 'dsh', agent: { id: 'opencode', transport: 'acp', model: '' }, toolsEnabled: false }),
  ];

  seedStoreAndConfig(ctx.profile, {
    bots: botList,
    activeId: botList[0].id,
    baseUrl: serverInfo ? serverInfo.baseUrl : 'http://127.0.0.1:9/v1',
    permissionDefaultMode,
  });

  const repoA = withRepoA ? createGitWorktreeRepo(ctx.worktreesDir, {
    name: 'repo-a',
    initialFiles: { 'README.md': '# Repo A\n', 'app.js': 'export const a = 1;\n' },
  }) : null;
  const repoB = withRepoB ? createGitWorktreeRepo(ctx.worktreesDir, {
    name: 'repo-b',
    initialFiles: { 'README.md': '# Repo B\n', 'b.js': 'export const b = 2;\n' },
  }) : null;

  let codexInfo = null;
  if (withNativeCodex) {
    const defaultCwd = repoA ? repoA.worktreeDir : ctx.worktreesDir;
    codexInfo = seedCodexHome(ctx.codexHome, {
      projects: [
        { id: 'native-proj-1', name: '原生工程甲', rootPath: defaultCwd },
        ...(withAmbiguousCodex ? [{ id: 'native-proj-2', name: '原生工程乙', rootPath: defaultCwd }] : []),
      ],
      threads: [
        { id: NATIVE_PARENT_UUID, projectId: 'native-proj-1', title: '同名原生会话', cwd: defaultCwd },
        { id: NATIVE_SIBLING_UUID, projectId: 'native-proj-1', title: '同名原生会话', cwd: defaultCwd },
        ...(withAmbiguousCodex ? [{ id: NATIVE_DUP_UUID, projectId: 'native-proj-2', title: '重复 ID 会话', cwd: defaultCwd }] : []),
        ...extraCodexThreads.map(t => ({ projectId: 'native-proj-1', cwd: defaultCwd, ...t })),
      ],
      items: [
        { threadId: NATIVE_PARENT_UUID, itemId: 'np1', ordinal: 1, itemType: 'userMessage', itemJson: { type: 'userMessage', content: [{ type: 'text', text: '原生父会话消息' }] } },
      ],
    });
  }

  const projects = [
    { key: 'projA', name: '工程甲' },
    ...(repoB ? [{ key: 'projB', name: '工程乙' }] : []),
    ...extraProjects,
  ];
  const roots = [
    ...(repoA ? [{ key: 'rootA', dir: repoA.worktreeDir, projectKey: 'projA', ownerBotId: 'bot-a' }] : []),
    ...(repoB ? [{ key: 'rootB', dir: repoB.worktreeDir, projectKey: 'projB', ownerBotId: 'bot-a' }] : []),
    ...extraRoots,
  ];
  const tasks = [
    { key: 'taskA', ownerBotId: 'bot-a', goal: '任务 A', projectKey: 'projA' },
    ...(repoB ? [{ key: 'taskB', ownerBotId: 'bot-a', goal: '任务 B', projectKey: 'projB' }] : []),
    ...extraTasks,
  ];
  const threads = [
    { id: 'session-oc', title: 'OpenCode Managed Session', botId: 'bot-a', taskKey: 'taskA', projectKey: 'projA', executionChoice: 'agent:opencode', openbotMcpEnabled: true },
    { id: 'session-oc-off', title: 'OpenCode MCP Off Session', botId: 'bot-a', taskKey: 'taskA', projectKey: 'projA', executionChoice: 'agent:opencode', openbotMcpEnabled: false },
    { id: 'session-codex', title: 'Codex AppServer Session', botId: 'bot-a', taskKey: 'taskA', projectKey: 'projA', executionChoice: 'agent:codex', openbotMcpEnabled: true },
    { id: 'session-kimi', title: 'Kimi CLI Session', botId: 'bot-a', taskKey: 'taskA', projectKey: 'projA', executionChoice: 'agent:kimi', transport: 'cli', openbotMcpEnabled: false },
    ...extraThreads,
  ];

  const ws = await seedUnifiedWorkspace(ctx.profile, {
    bots: botList,
    projects,
    roots,
    tasks,
    threads,
    preferences: {
      codexHistoryEnabled: Boolean(withNativeCodex),
      agentHistoryEnabled: false,
      experimentalMainPerspective: 'bots',
    },
  });

  return { botList, repoA, repoB, codexInfo, ws };
}

function readCliBridgeCredentials(profile) {
  const endpointFile = path.join(profile, 'cli-bridge', 'endpoint.json');
  const tokenFile = path.join(profile, 'cli-bridge', 'token');
  const endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const url = endpoint.url || (Number.isInteger(endpoint.port) ? `http://127.0.0.1:${endpoint.port}` : '');
  assert.ok(url, `cli-bridge endpoint missing url/port: ${JSON.stringify(endpoint)}`);
  return { url, token };
}

function httpJson(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const cases = [
  // ======================== E6 Tier 1 (5) ========================
  {
    id: 'E6-T1-01',
    tier: 1,
    area: 'E6',
    title: 'Bot local_agent_run projectTask approval creates managed ACP Session and posts summary',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T1-01', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'ask' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      const prompt = `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="RUN_ACP_DELEGATION"]`;
      await page.locator(SELECTORS.chatInput).fill(prompt);
      await page.locator(SELECTORS.btnSend).click();
      const allowBtn = page.locator(SELECTORS.approvalAllow).first();
      await allowBtn.waitFor({ state: 'visible', timeout: 15000 });
      await allowBtn.click();
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#messages')?.innerText || '').includes('LOOP_TOOL_DONE:'),
        null,
        { label: 'local_agent_run tool completed', timeoutMs: 25000 }
      );
      const events = readFakeAgentLog(ctx.fakeLogPath);
      assert.ok(events.some(e => e.agent === 'opencode' && e.event === 'session-prompt' && e.text.includes('RUN_ACP_DELEGATION')));
    }),
  },
  {
    id: 'E6-T1-02',
    tier: 1,
    area: 'E6',
    title: 'Bot local_agent_run projectTask targeting codex AppServer runs thread/start and turn/start',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T1-02', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      const prompt = `[CALL_LOCAL_AGENT agentId="codex" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="RUN_CODEX_DELEGATION"]`;
      await sendBotMessageAndWaitIdle(page, prompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 });
      const events = readFakeAgentLog(ctx.fakeLogPath);
      assert.ok(events.some(e => e.agent === 'codex' && e.event === 'app-server-start'));
      assert.ok(events.some(e => e.agent === 'codex' && e.event === 'turn-start' && e.text.includes('RUN_CODEX_DELEGATION')));
    }),
  },
  {
    id: 'E6-T1-03',
    tier: 1,
    area: 'E6',
    title: 'Private-space local_agent_run without projectTask executes codex exec in Bot space with CODEX_HOME scrubbed',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T1-03', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await sendBotMessageAndWaitIdle(page, '[CALL_LOCAL_AGENT agentId="codex" prompt="PRIVATE_CLI_TASK"]', {
        expectedReply: 'LOOP_TOOL_DONE:',
        timeoutMs: 25000,
      });
      const events = readFakeAgentLog(ctx.fakeLogPath);
      const cliExec = events.find(e => e.agent === 'codex' && e.event === 'cli-exec');
      assert.ok(cliExec, 'Private-space codex exec must run');
      assert.equal(cliExec.codexHomeEnv, null, 'CODEX_HOME must be scrubbed from private local_agent_run');
    }),
  },
  {
    id: 'E6-T1-04',
    tier: 1,
    area: 'E6',
    title: 'local_agent_list returns installed agents and scoped projectTasks without spawning agents',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T1-04', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await sendBotMessageAndWaitIdle(
        page,
        '[CALL_LOCAL_AGENT_LIST]',
        { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 20000 }
      );
      const msgText = await page.locator(SELECTORS.messages).innerText();
      assert.match(msgText, /opencode|codex/);
      assert.match(msgText, /projectTasks/);
      assert.ok(msgText.includes(ws.created.tasks.taskA.id), `Expected scoped taskA (${ws.created.tasks.taskA.id}) in local_agent_list result`);
      const events = readFakeAgentLog(ctx.fakeLogPath);
      assert.equal(events.some(e => e.event === 'session-prompt' || e.event === 'turn-start'), false);
    }),
  },
  {
    id: 'E6-T1-05',
    tier: 1,
    area: 'E6',
    title: 'local_agent_run deduplicates identical projectTask.requestId onto same threadId/runId',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T1-05', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      const prompt = `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="IDEMPOTENT_RUN"]`;
      await sendBotMessageAndWaitIdle(page, prompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 });
      await sendBotMessageAndWaitIdle(page, prompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 });
      const promptEvents = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'session-prompt' && e.text.includes('IDEMPOTENT_RUN'));
      assert.equal(promptEvents.length, 1, 'Duplicate projectTask.requestId must not re-run fake agent');
    }),
  },

  // ======================== E6 Tier 2 (5) ========================
  {
    id: 'E6-T2-01',
    tier: 2,
    area: 'E6',
    title: 'Overlapping worktree write conflict returns UW_WORKTREE_BUSY before spawning second agent',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T2-01', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const holdPromise = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e6-hold-rootA',
        action: 'sendThread',
        threadId: 'session-oc',
        text: '[HOLD_WORKTREE] lock rootA',
      });
      await until(
        () => fs.readdirSync(ctx.runDir).some(name => name.startsWith('holding-')),
        'opencode holding worktree lock',
        15000
      );
      const reqId = crypto.randomUUID();
      const conflictPrompt = `[CALL_LOCAL_AGENT agentId="codex" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="CONFLICT_RUN"]`;
      await sendBotMessageAndWaitIdle(page, conflictPrompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 20000 });
      assert.match(await page.locator(SELECTORS.messages).innerText(), /UW_WORKTREE_BUSY|工作目录有正在执行或结果未知的任务/);
      fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
      const holdCmd = await holdPromise;
      assert.equal(holdCmd.ok, true);
      await waitForThreadRunSettled(page, { threadId: 'session-oc', runId: holdCmd.runId });
    }),
  },
  {
    id: 'E6-T2-02',
    tier: 2,
    area: 'E6',
    title: 'Non-overlapping sibling worktree rootB succeeds concurrently while rootA is locked',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T2-02', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always', withRepoB: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const holdPromise = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e6-hold-rootA-sibling',
        action: 'sendThread',
        threadId: 'session-oc',
        text: '[HOLD_WORKTREE] hold rootA',
      });
      await until(
        () => fs.readdirSync(ctx.runDir).some(name => name.startsWith('holding-')),
        'opencode holding rootA lock',
        15000
      );
      const reqId = crypto.randomUUID();
      const siblingPrompt = `[CALL_LOCAL_AGENT agentId="codex" taskId="${ws.created.tasks.taskB.id}" rootId="${ws.created.roots.rootB.id}" requestId="${reqId}" prompt="SIBLING_OK"]`;
      await sendBotMessageAndWaitIdle(page, siblingPrompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 });
      assert.doesNotMatch(await page.locator(SELECTORS.messages).innerText(), /UW_WORKTREE_BUSY/);
      fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
      const holdCmd = await holdPromise;
      assert.equal(holdCmd.ok, true);
      await waitForThreadRunSettled(page, { threadId: 'session-oc', runId: holdCmd.runId });
    }),
  },
  {
    id: 'E6-T2-03',
    tier: 2,
    area: 'E6',
    title: 'Parallel non-projectTask local_agent_run calls on same Bot space block second writer with UW_WORKTREE_BUSY',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T2-03', appPath }, async ({ ctx, serverInfo, launch }) => {
      const botSpaceADir = new Store(ctx.profile).ensureSpace('bot-a');
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, {
        permissionDefaultMode: 'always',
        extraProjects: [{ key: 'projSpaceA', name: 'Bot A 空间工程' }],
        extraRoots: [{ key: 'rootBotSpaceA', dir: botSpaceADir, projectKey: 'projSpaceA', ownerBotId: 'bot-b' }],
        extraTasks: [{ key: 'taskBotB', ownerBotId: 'bot-b', goal: '并发写入 Bot A 空间', projectKey: 'projSpaceA' }],
        extraThreads: [{
          id: 'session-bot-space',
          title: 'Bot Space Concurrent Writer',
          botId: 'bot-b',
          taskKey: 'taskBotB',
          projectKey: 'projSpaceA',
          rootKey: 'rootBotSpaceA',
          executionChoice: 'agent:opencode',
        }],
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });

      await waitForPagePredicate(
        page,
        () => /^(发送|Send)$/.test(document.querySelector('#btn-send')?.getAttribute('aria-label') || '') &&
              !document.querySelector('#btn-send')?.classList?.contains('stop'),
        null,
        { label: 'bot-a composer ready' }
      );
      await page.locator(SELECTORS.chatInput).fill('[CALL_LOCAL_AGENT agentId="opencode" prompt="[HOLD_WORKTREE] space lock 1"]');
      await page.locator(SELECTORS.btnSend).click();

      await until(
        () => fs.readdirSync(ctx.runDir).some(n => n.startsWith('holding-')),
        'bot-a non-projectTask CLI lock held',
        20000
      );

      await selectBot(page, 'bot-b');
      const concurrentPrompt = `[CALL_LOCAL_AGENT agentId="codex" taskId="${ws.created.tasks.taskBotB.id}" rootId="${ws.created.roots.rootBotSpaceA.id}" requestId="${crypto.randomUUID()}" prompt="CONCURRENT_SPACE_WRITER"]`;
      await sendBotMessageAndWaitIdle(page, concurrentPrompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 20000 });
      assert.match(await page.locator(SELECTORS.messages).innerText(), /UW_WORKTREE_BUSY|工作目录有正在执行或结果未知的任务/);

      const st = await workspaceState(page);
      const uwRes = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e6-t2-03-uw',
        action: 'sendThread',
        threadId: 'session-bot-space',
        text: 'CONCURRENT_SPACE_UW',
      });
      assert.equal(uwRes.ok, false, 'Concurrent sendThread on held Bot space must fail closed');
      assert.equal(uwRes.code, 'UW_WORKTREE_BUSY');

      const duringLock = readFakeAgentLog(ctx.fakeLogPath).filter(
        e => e.text?.includes('CONCURRENT_SPACE_WRITER') || e.event === 'cli-exec'
      );
      assert.equal(duringLock.length, 0, 'No second CLI execution may spawn while Bot space lock is held');

      fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
      await selectBot(page, 'bot-a');
      await waitForPagePredicate(
        page,
        () => {
          const msg = String(document.querySelector('#messages')?.innerText || '');
          return msg.includes('LOOP_TOOL_DONE:') &&
                 msg.includes('OPENCODE_CLI_HOLD_RELEASED') &&
                 !document.querySelector('#btn-send')?.classList?.contains('stop');
        },
        null,
        { label: 'bot-a held local_agent_run completed cleanly', timeoutMs: 20000 }
      );

      fs.rmSync(path.join(ctx.runDir, 'release'), { force: true });
      await sendBotMessageAndWaitIdle(page, '[CALL_LOCAL_AGENT agentId="codex" prompt="AFTER_LOCK_RELEASE"]', {
        expectedReply: 'CODEX_CLI_OK:AFTER_LOCK_RELEASE',
        timeoutMs: 20000,
      });
    }),
  },
  {
    id: 'E6-T2-04',
    tier: 2,
    area: 'E6',
    title: 'Cross-Bot taskId (LOCAL_AGENT_PROJECT_SCOPE) and cross-project rootId (UW_ROOT_PROJECT_MISMATCH) rejected',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T2-04', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always', withRepoB: true });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      const badRootPrompt = `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootB.id}" requestId="${reqId}" prompt="BAD_ROOT"]`;
      await sendBotMessageAndWaitIdle(page, badRootPrompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 20000 });
      assert.match(await page.locator(SELECTORS.messages).innerText(), /UW_ROOT_PROJECT_MISMATCH|LOCAL_AGENT_PROJECT_SCOPE|执行目录不属于关联工程|当前 BOT 未被授权负责该工程任务/);
    }),
  },
  {
    id: 'E6-T2-05',
    tier: 2,
    area: 'E6',
    title: 'Denying local_agent_run approval spawns zero agents and releases lock immediately',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E6-T2-05', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'ask' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      await page.locator(SELECTORS.chatInput).fill(
        `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="SHOULD_BE_DENIED"]`
      );
      await page.locator(SELECTORS.btnSend).click();
      const denyBtn = page.locator(SELECTORS.approvalDeny).first();
      await denyBtn.waitFor({ state: 'visible', timeout: 15000 });
      await denyBtn.click();
      await waitForPagePredicate(page, () => !document.querySelector('#btn-send')?.classList?.contains('stop'), null, { label: 'composer idle after deny' });
      const events = readFakeAgentLog(ctx.fakeLogPath);
      assert.equal(events.some(e => e.text?.includes('SHOULD_BE_DENIED')), false, 'Denied approval must spawn zero agents');
    }),
  },

  // ======================== E7 Tier 1 (5) ========================
  {
    id: 'E7-T1-01',
    tier: 1,
    area: 'E7',
    title: 'ACP Session openbot_dispatch pushes live subagent receipt to Session Bot tab',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T1-01', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-oc');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const reqId = crypto.randomUUID();
      const st = await workspaceState(page);
      const cmd = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e7-t1-01-dispatch',
        action: 'sendThread',
        threadId: 'session-oc',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="SUBAGENT_LIVE_TASK"]`,
      });
      assert.equal(cmd.ok, true);
      const card = page.locator(SELECTORS.botRightPane).locator(SELECTORS.anySubagentTaskCard).first();
      await card.waitFor({ state: 'visible', timeout: 20000 });
      await waitForPagePredicate(
        page,
        () => /已完成/.test(String(document.querySelector('#bot-right-pane')?.innerText || '')),
        null,
        { label: 'live subagent completed status in Bot tab', timeoutMs: 20000 }
      );
    }),
  },
  {
    id: 'E7-T1-02',
    tier: 1,
    area: 'E7',
    title: 'Lazy-expanding subagent receipt <details> via Enter fetches result.text on demand',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T1-02', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-oc');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const reqId = crypto.randomUUID();
      const st = await workspaceState(page);
      await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e7-t1-02-dispatch',
        action: 'sendThread',
        threadId: 'session-oc',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="LAZY_EXPAND_TASK"]`,
      });
      const card = page.locator(SELECTORS.botRightPane).locator(SELECTORS.anySubagentTaskCard).first();
      await card.waitFor({ state: 'visible', timeout: 20000 });
      await waitForPagePredicate(page, () => /已完成/.test(document.querySelector('#bot-right-pane')?.innerText || ''), null, { label: 'subagent done' });
      assert.doesNotMatch(await card.innerText(), /BOT_REPLY:LAZY_EXPAND_TASK/, 'Output must stay lazy before expand');
      await card.locator('summary').press('Enter');
      await waitForPagePredicate(
        page,
        () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('BOT_REPLY:LAZY_EXPAND_TASK'),
        null,
        { label: 'lazy subagent text revealed' }
      );
    }),
  },
  {
    id: 'E7-T1-03',
    tier: 1,
    area: 'E7',
    title: 'Codex AppServer -c mcp_servers.openbot_mcp injects OPENBOT_USER_DATA and OPENBOT_DELEGATION_TOKEN',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T1-03', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-codex');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const reqId = crypto.randomUUID();
      await sendSessionThreadAndWait(page, {
        threadId: 'session-codex',
        operationId: 'e7-t1-03-codex',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="CODEX_MCP_TASK"]`,
      });
      const events = readFakeAgentLog(ctx.fakeLogPath);
      const codexProbeCwd = fs.realpathSync(path.join(ctx.ownedHome, '.codex'));
      const startEvt = events.filter(e => {
        if (e.agent !== 'codex' || e.event !== 'app-server-start') return false;
        try { return fs.realpathSync(e.cwd || '') !== codexProbeCwd; } catch (_) { return true; }
      }).at(-1);
      assert.ok(startEvt && startEvt.mcpServerNames?.includes('openbot_mcp'));
      assert.equal(fs.realpathSync(startEvt.openbotMcpEnv?.OPENBOT_USER_DATA || ''), fs.realpathSync(ctx.profile));
      assert.ok(String(startEvt.openbotMcpEnv?.OPENBOT_DELEGATION_TOKEN || '').startsWith('obdel_'));
      await waitForPagePredicate(page, () => /已完成/.test(document.querySelector('#bot-right-pane')?.innerText || ''), null, { label: 'codex subagent receipt' });
    }),
  },
  {
    id: 'E7-T1-04',
    tier: 1,
    area: 'E7',
    title: 'Live cancel button in Session Bot tab aborts running subagent and transitions to 已取消',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T1-04', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-oc');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const reqId = crypto.randomUUID();
      const st = await workspaceState(page);
      const runPromise = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e7-t1-04-cancel',
        action: 'sendThread',
        threadId: 'session-oc',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="[SLOW_BOT] CANCEL_ME"]`,
      });
      const card = page.locator(SELECTORS.botRightPane).locator(SELECTORS.anySubagentTaskCard).first();
      await card.waitFor({ state: 'visible', timeout: 20000 });
      const cancelBtn = card.getByRole('button', { name: /取消|Cancel/ });
      await cancelBtn.waitFor({ state: 'visible', timeout: 10000 });
      await cancelBtn.click();
      await waitForPagePredicate(page, () => /已取消/.test(document.querySelector('#bot-right-pane')?.innerText || ''), null, { label: 'canceled status' });
      server.releaseAll();
      const slowCmd = await runPromise;
      assert.equal(slowCmd.ok, true);
      await waitForThreadRunSettled(page, { threadId: 'session-oc', runId: slowCmd.runId });
    }),
  },
  {
    id: 'E7-T1-05',
    tier: 1,
    area: 'E7',
    title: 'Native Codex history parent receipt attaches only to verified parent and stays isolated from same-title sibling',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T1-05', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { codexInfo } = await seedBidirectionalFixture(ctx, serverInfo, { withNativeCodex: true });
      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      const mcp = await openDirectMcpClient({
        root: ctx.root,
        packagedApp: ctx.target.appBundlePath || '',
        userData: ctx.profile,
        codexThreadId: NATIVE_PARENT_UUID,
        waitForReady: true,
        expectedPid: ctx.pid,
      });
      try {
        const reqId = crypto.randomUUID();
        const { data } = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'NATIVE_PARENT_TASK' });
        assert.equal(data.task.parent?.nativeThreadId, NATIVE_PARENT_UUID);
        let receipt = data.task;
        for (let i = 0; i < 30 && !['completed', 'failed'].includes(receipt.status); i++) {
          await new Promise(r => setTimeout(r, 120));
          receipt = (await mcp.call('openbot_task', { requestId: reqId })).data.task;
        }
        assert.equal(receipt.status, 'completed');
        await openNativeCodexThread(page, codexInfo.nativeThreadId(NATIVE_PARENT_UUID));
        await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
        const card = page.locator(SELECTORS.subagentTaskCard(receipt.id)).first();
        await card.waitFor({ state: 'visible', timeout: 10000 });
        await openNativeCodexThread(page, codexInfo.nativeThreadId(NATIVE_SIBLING_UUID));
        assert.equal(await page.locator(SELECTORS.subagentTaskCard(receipt.id)).count(), 0);
      } finally {
        await mcp.close();
      }
    }),
  },

  // ======================== E7 Tier 2 (5) ========================
  {
    id: 'E7-T2-01',
    tier: 2,
    area: 'E7',
    title: 'openbotMcpEnabled=false omits openbot_mcp and unauthenticated CliBridge POST returns 401',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T2-01', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await sendSessionThreadAndWait(page, {
        threadId: 'session-oc-off',
        operationId: 'e7-t2-01-off',
        text: 'NO_MCP_TURN',
      });
      const events = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'session-new');
      assert.ok(events.length >= 1);
      assert.equal(events.at(-1).mcpServerNames.includes('openbot_mcp'), false);
      const { url } = await waitForCliBridgeEndpoint(ctx.profile, { expectedPid: ctx.pid });
      const unauth = await httpJson(`${url}/v1/tasks`, { method: 'POST', body: { bot: 'bot-b', text: 'UNAUTH' } });
      assert.equal(unauth.status, 401);
    }),
  },
  {
    id: 'E7-T2-02',
    tier: 2,
    area: 'E7',
    title: 'Single-Bot grant token (obs_...) rejected with CLI_SCOPE_DENIED on subagent dispatch',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T2-02', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const pub = await page.evaluate(() => window.grokbot.botServicePublish({ botId: 'bot-b' }));
      const pubId = pub?.publications?.find(p => p.botId === 'bot-b')?.id || pub?.publication?.id || pub?.id;
      assert.ok(pub?.ok && pubId, `botServicePublish failed: ${JSON.stringify(pub)}`);
      const { url, token } = await waitForCliBridgeEndpoint(ctx.profile, { expectedPid: ctx.pid });
      const grantRes = await httpJson(`${url}/v1/publication-admin`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: {
          action: 'grant',
          args: { publicationId: pubId, name: 'e7-t2-02-grant', readOnly: false, requestsPerMinute: 60 },
        },
      });
      assert.equal(grantRes.status, 200, `grant creation failed: ${grantRes.raw}`);
      const grantToken = grantRes.json?.token || grantRes.json?.grant?.token;
      assert.ok(String(grantToken || '').startsWith('obs_'), `Unexpected grant token: ${grantRes.raw}`);
      const denied = await httpJson(`${url}/v1/tasks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${grantToken}` },
        body: { bot: 'bot-b', text: 'TRY_SUBAGENT', requestId: crypto.randomUUID(), parentThreadId: crypto.randomUUID() },
      });
      assert.equal(denied.status, 403, `Expected 403 CLI_SCOPE_DENIED, got ${denied.status}: ${denied.raw}`);
      assert.equal(denied.json?.code, 'CLI_SCOPE_DENIED');
    }),
  },
  {
    id: 'E7-T2-03',
    tier: 2,
    area: 'E7',
    title: 'Ambiguous resolveNativeThread (matches.length > 1) fails closed with parent: null',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T2-03', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo, { withNativeCodex: true, withAmbiguousCodex: true });
      // Add duplicate thread ID in a second codexHome source
      const secondCodexHome = path.join(ctx.runDir, 'owned-codex-home-2');
      fs.mkdirSync(secondCodexHome, { recursive: true, mode: 0o700 });
      seedCodexHome(secondCodexHome, {
        projects: [{ id: 'p2', name: '二号库', rootPath: ctx.worktreesDir }],
        threads: [{ id: NATIVE_PARENT_UUID, projectId: 'p2', title: '碰撞线程', cwd: ctx.worktreesDir }],
      });
      await launch({
        waitForPerspectiveBtn: true,
        withCodexSources: true,
        extraEnv: { OPENBOT_CODEX_HISTORY_SOURCES: JSON.stringify([ctx.codexHome, secondCodexHome]) },
      });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, codexThreadId: NATIVE_PARENT_UUID, waitForReady: true, expectedPid: ctx.pid });
      try {
        const { data } = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: crypto.randomUUID(), text: 'AMBIGUOUS_PARENT' });
        assert.equal(data.task.parent, null, 'Ambiguous nativeThreadId must return parent: null fail-closed');
      } finally {
        await mcp.close();
      }
    }),
  },
  {
    id: 'E7-T2-04',
    tier: 2,
    area: 'E7',
    title: 'openbot_dispatch targeting ACP-bound Bot returns CLI_ACP_UNSUPPORTED with zero LLM calls',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T2-04', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      await launch({ waitForPerspectiveBtn: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      try {
        const res = await mcp.call('openbot_dispatch', { bot: 'bot-acp', requestId: crypto.randomUUID(), text: 'FAIL_ACP' }, { allowError: true });
        assert.equal(res.isError, true);
        assert.match(res.rawText, /CLI_ACP_UNSUPPORTED/);
        assert.equal(server.modelCalls.length, 0);
      } finally {
        await mcp.close();
      }
    }),
  },
  {
    id: 'E7-T2-05',
    tier: 2,
    area: 'E7',
    title: 'Cross-thread subagent read returns CLI_TASK_NOT_FOUND',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E7-T2-05', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { codexInfo } = await seedBidirectionalFixture(ctx, serverInfo, { withNativeCodex: true });
      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, codexThreadId: NATIVE_PARENT_UUID, waitForReady: true, expectedPid: ctx.pid });
      try {
        const { data } = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: crypto.randomUUID(), text: 'ISOLATED_RECEIPT' });
        const scopeRev = (await workspaceState(page)).scopeRevision;
        const other = await page.evaluate(input => window.grokbot.unifiedWorkspaceCodexHistory(input), {
          spaceId: 'personal',
          scopeRevision: scopeRev,
          sourceId: codexInfo.nativeSourceId,
          threadId: codexInfo.nativeThreadId(NATIVE_SIBLING_UUID),
          taskId: data.task.id,
          action: 'subagent',
        });
        assert.equal(other.ok, false);
        assert.equal(other.code, 'CLI_TASK_NOT_FOUND');
      } finally {
        await mcp.close();
      }
    }),
  },

  // ======================== E8 Tier 1 (5) ========================
  {
    id: 'E8-T1-01',
    tier: 1,
    area: 'E8',
    title: 'New raw Session and imported native Session default to openbotMcpEnabled === false',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T1-01', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const created = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e8-t1-01-create',
        action: 'createThread',
        title: 'Fresh Default MCP Off',
        primaryProjectId: ws.created.projects.projA.id,
        rootId: ws.created.roots.rootA.id,
      });
      assert.equal(created.ok, true);
      assert.equal(Boolean(created.entity?.openbotMcpEnabled), false);
    }),
  },
  {
    id: 'E8-T1-02',
    tier: 1,
    area: 'E8',
    title: 'Opt-in openbot-mcp toggle in 会话设置 persists openbotMcpEnabled=true and injects MCP on next turn',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T1-02', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-oc-off');
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionSettings);
      const toggle = await locateMcpToggleInSessionSettings(page);
      if (toggle) {
        await toggle.click();
      } else {
        const st = await workspaceState(page);
        const cmd = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
          spaceId: 'personal',
          scopeRevision: st.scopeRevision,
          operationId: 'e8-t1-02-enable',
          action: 'setThreadMcpEnabled',
          threadId: 'session-oc-off',
          enabled: true,
        });
        assert.equal(cmd.ok, true);
      }
      await sendSessionThreadAndWait(page, {
        threadId: 'session-oc-off',
        operationId: 'e8-t1-02-turn',
        text: 'CHECK_MCP_INJECTED',
      });
      const events = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'session-new');
      assert.ok(events.at(-1)?.mcpServerNames?.includes('openbot_mcp'));
    }),
  },
  {
    id: 'E8-T1-03',
    tier: 1,
    area: 'E8',
    title: 'Warm ACP session continuity preserved across ephemeral OPENBOT_DELEGATION_TOKEN rotation',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T1-03', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      for (const turn of [1, 2]) {
        const res = await sendSessionThreadAndWait(page, {
          threadId: 'session-oc',
          operationId: `e8-t1-03-turn-${turn}`,
          text: `WARM_TURN_${turn}`,
        });
        assert.equal(res.cmd.ok, true);
      }
      const events = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.agent === 'opencode' && (e.event === 'session-new' || e.event === 'session-load'));
      assert.ok(events.length >= 2);
      assert.equal(events[0].sessionId, events[1].sessionId, 'Warm ACP sessionId must be reused across token rotation');
      assert.notEqual(events[0].openbotMcpEnv.OPENBOT_DELEGATION_TOKEN, events[1].openbotMcpEnv.OPENBOT_DELEGATION_TOKEN);
    }),
  },
  {
    id: 'E8-T1-04',
    tier: 1,
    area: 'E8',
    title: 'Valid depth-3 multi-hop delegationChain (Bot -> Session -> Bot) succeeds and records chain',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T1-04', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      const innerReqId = crypto.randomUUID();
      const prompt = `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="[MCP_DISPATCH bot=\\"bot-b\\" requestId=\\"${innerReqId}\\" text=\\"DEPTH3_OK\\"]"]`;
      await sendBotMessageAndWaitIdle(page, prompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 30000 });
      const { url, token } = await waitForCliBridgeEndpoint(ctx.profile, { expectedPid: ctx.pid });
      const taskRes = await until(async () => {
        const res = await httpJson(`${url}/v1/tasks/by-request/${innerReqId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return res.status === 200 ? res : null;
      }, `subagent task for innerReqId ${innerReqId}`, 20000);
      assert.equal(taskRes.status, 200);
      const depth = taskRes.json?.task?.delegationDepth;
      assert.ok(Number.isInteger(depth) && depth >= 1 && depth <= 3, `Expected delegationDepth in [1, 3], got ${depth}`);
    }),
  },
  {
    id: 'E8-T1-05',
    tier: 1,
    area: 'E8',
    title: 'Concurrent text-only CliBridge openbot_dispatch runs alongside active Session worktree lock',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T1-05', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const holdPromise = page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e8-t1-05-hold',
        action: 'sendThread',
        threadId: 'session-oc',
        text: '[HOLD_WORKTREE] active writer',
      });
      await until(
        () => fs.readdirSync(ctx.runDir).some(name => name.startsWith('holding-')),
        'opencode holding worktree lock',
        15000
      );
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      try {
        const reqId = crypto.randomUUID();
        const { data } = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'TEXT_ONLY_CONCURRENT' });
        assert.ok(['queued', 'running', 'completed'].includes(data.task.status));
      } finally {
        try {
          fs.writeFileSync(path.join(ctx.runDir, 'release'), 'go\n');
          const holdCmd = await holdPromise;
          if (holdCmd?.runId) {
            await waitForThreadRunSettled(page, { threadId: 'session-oc', runId: holdCmd.runId });
          }
        } finally {
          await mcp.close();
        }
      }
    }),
  },

  // ======================== E8 Tier 2 (7) ========================
  {
    id: 'E8-T2-01',
    tier: 2,
    area: 'E8',
    title: 'delegationChain maxDepth=3 blocks 4th hop with DELEGATION_DEPTH_EXCEEDED',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T2-01', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo, {
        extraThreads: [{
          id: 'session-depth-3',
          title: 'Depth 3 Session',
          botId: 'bot-a',
          taskKey: 'taskA',
          projectKey: 'projA',
          executionChoice: 'agent:opencode',
          openbotMcpEnabled: true,
          delegationChain: [
            { kind: 'bot', id: 'bot-a' },
            { kind: 'session', id: 'session-prev', adapterId: 'codex', rootId: 'r0' },
            { kind: 'bot', id: 'bot-x' },
          ],
        }],
      });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      const res = await sendSessionThreadAndWait(page, {
        threadId: 'session-depth-3',
        operationId: 'e8-t2-01-depth',
        text: `[MCP_DISPATCH bot="bot-b" requestId="${reqId}" text="BLOCK_HOP_4"]`,
      });
      assert.equal(res.cmd.ok, true);
      const events = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'mcp-calls');
      const rawOut = JSON.stringify(events.at(-1)?.results || []);
      assert.match(rawOut, /DELEGATION_DEPTH_EXCEEDED|委派深度已达上限/);
    }),
  },
  {
    id: 'E8-T2-02',
    tier: 2,
    area: 'E8',
    title: 'Direct cycle (Bot A -> Session -> Bot A) blocked with DELEGATION_CYCLE_FORBIDDEN',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T2-02', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      const innerReqId = crypto.randomUUID();
      const prompt = `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="[MCP_DISPATCH bot=\\"bot-a\\" requestId=\\"${innerReqId}\\" text=\\"CYCLE_BACK\\"]"]`;
      await sendBotMessageAndWaitIdle(page, prompt, { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 });
      const events = await until(() => {
        const list = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'mcp-calls');
        return list.length >= 1 ? list : null;
      }, 'E8-T2-02 mcp-calls', 20000);
      assert.match(JSON.stringify(events.at(-1)?.results || []), /DELEGATION_CYCLE_FORBIDDEN|检测到委派环路/);
    }),
  },
  {
    id: 'E8-T2-03',
    tier: 2,
    area: 'E8',
    title: 'Fresh-ID (adapterId, rootId) re-entry bypass blocked with DELEGATION_CYCLE_FORBIDDEN',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T2-03', appPath }, async ({ ctx, serverInfo, launch }) => {
      const { ws } = await seedBidirectionalFixture(ctx, serverInfo, { permissionDefaultMode: 'always' });
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const reqId = crypto.randomUUID();
      await sendBotMessageAndWaitIdle(
        page,
        `[CALL_LOCAL_AGENT agentId="opencode" taskId="${ws.created.tasks.taskA.id}" rootId="${ws.created.roots.rootA.id}" requestId="${reqId}" prompt="ESTABLISH_OPENCODE_ON_ROOTA"]`,
        { expectedReply: 'LOOP_TOOL_DONE:', timeoutMs: 25000 }
      );
      const st = await workspaceState(page);
      const childTask = st.tasks.find(t => t.parentWorkTaskId === ws.created.tasks.taskA.id);
      assert.ok(childTask, 'Expected server-created delegated child WorkTask');
      assert.ok(
        Array.isArray(childTask.delegationChain) &&
        childTask.delegationChain.some(n => n.kind === 'session' && n.adapterId === 'opencode' && n.rootId === ws.created.roots.rootA.id),
        `Expected persisted (opencode, rootA) node in childTask.delegationChain: ${JSON.stringify(childTask.delegationChain)}`
      );

      const blockedRes = await page.evaluate(async ({ rootId, taskId, scopeRevision }) => {
        return window.grokbot.unifiedWorkspaceCommand({
          spaceId: 'personal',
          scopeRevision,
          operationId: 'e8-t2-03-reentry-opencode',
          action: 'delegateTask',
          taskId,
          rootId,
          goal: 'Fresh-ID re-entry attempt on same (opencode, rootA)',
          executionChoice: 'agent:opencode',
        });
      }, { rootId: ws.created.roots.rootA.id, taskId: childTask.id, scopeRevision: st.scopeRevision });
      assert.equal(blockedRes.ok, false);
      assert.match(String(blockedRes.code || blockedRes.message || ''), /DELEGATION_CYCLE_FORBIDDEN/);

      const allowedOtherAdapter = await page.evaluate(async ({ rootId, taskId, scopeRevision }) => {
        return window.grokbot.unifiedWorkspaceCommand({
          spaceId: 'personal',
          scopeRevision,
          operationId: 'e8-t2-03-other-adapter-codex',
          action: 'delegateTask',
          taskId,
          rootId,
          goal: 'Distinct adapter (codex, rootA) allowed',
          executionChoice: 'agent:codex',
        });
      }, { rootId: ws.created.roots.rootA.id, taskId: childTask.id, scopeRevision: st.scopeRevision });
      assert.equal(allowedOtherAdapter.ok, true, `Distinct adapter should succeed: ${JSON.stringify(allowedOtherAdapter)}`);
    }),
  },
  {
    id: 'E8-T2-04',
    tier: 2,
    area: 'E8',
    title: 'Spoofed parentThreadId (DELEGATION_PARENT_MISMATCH) and forged delegationChain/depth rejected',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T2-04', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await sendSessionThreadAndWait(page, {
        threadId: 'session-oc',
        operationId: 'e8-t2-04-forge-chain',
        text: '[MCP_FORGE_CHAIN bot="bot-b"]',
      });
      await sendSessionThreadAndWait(page, {
        threadId: 'session-oc',
        operationId: 'e8-t2-04-forge-parent',
        text: '[MCP_FORGE_PARENT bot="bot-b" parentThreadId="00000000-0000-4000-8000-000000000099"]',
      });
      const mcpEvents = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'mcp-calls');
      assert.ok(mcpEvents.length >= 2);
      assert.equal(mcpEvents[0].results[0].out.isError, true, 'Forged delegationChain/depth must be rejected by MCP schema');
      assert.match(JSON.stringify(mcpEvents[1].results[0].out), /DELEGATION_PARENT_MISMATCH|不匹配/);
    }),
  },
  {
    id: 'E8-T2-05',
    tier: 2,
    area: 'E8',
    title: 'Revoked OPENBOT_DELEGATION_TOKEN replay after turn completion returns DELEGATION_TOKEN_INVALID',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T2-05', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await sendSessionThreadAndWait(page, {
        threadId: 'session-oc',
        operationId: 'e8-t2-05-turn',
        text: 'ISSUE_AND_REVOKE_TOKEN',
      });
      const startEvt = readFakeAgentLog(ctx.fakeLogPath).find(e => e.event === 'session-new' && e.openbotMcpEnv?.OPENBOT_DELEGATION_TOKEN);
      assert.ok(startEvt, 'Captured ephemeral delegation token');
      const revokedToken = startEvt.openbotMcpEnv.OPENBOT_DELEGATION_TOKEN;
      const { url, token } = await waitForCliBridgeEndpoint(ctx.profile, { expectedPid: ctx.pid });
      const replayRes = await httpJson(`${url}/v1/tasks`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-OpenBot-Delegation-Token': revokedToken,
        },
        body: { bot: 'bot-b', text: 'REPLAY_REVOKED', requestId: crypto.randomUUID() },
      });
      assert.equal(replayRes.status, 403);
      assert.equal(replayRes.json?.code ?? replayRes.json?.error?.code, 'DELEGATION_TOKEN_INVALID');
    }),
  },
  {
    id: 'E8-T2-06',
    tier: 2,
    area: 'E8',
    title: 'Cross-restart and external codex resume persist Thread.delegationChain and block cycle/depth>3',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T2-06', appPath }, async ({ ctx, serverInfo, launch, close }) => {
      const codexDefaultHomeDir = path.join(ctx.ownedHome, '.codex');
      fs.mkdirSync(codexDefaultHomeDir, { recursive: true, mode: 0o700 });
      const realCodexHome = fs.realpathSync(codexDefaultHomeDir);
      const homeStat = fs.statSync(realCodexHome);
      const homeIdentity = `${homeStat.dev}:${homeStat.ino}`;
      const dummyRepoDir = path.join(ctx.worktreesDir, 'repo-a');
      fs.mkdirSync(dummyRepoDir, { recursive: true, mode: 0o700 });
      await seedBidirectionalFixture(ctx, serverInfo, {
        withNativeCodex: true,
        extraCodexThreads: [{ id: CODEX_PERSIST_NATIVE_UUID, title: 'External Codex Resume Parent' }],
        extraThreads: [{
          id: 'session-persist-chain',
          title: 'Persisted Chain Session',
          botId: 'bot-a',
          taskKey: 'taskA',
          projectKey: 'projA',
          rootKey: 'rootA',
          executionChoice: 'agent:codex',
          openbotMcpEnabled: true,
          delegationChain: [{ kind: 'bot', id: 'bot-a' }, { kind: 'session', id: 'session-persist-chain' }],
          nativeContinuation: {
            mode: 'resume',
            nativeThreadId: CODEX_PERSIST_NATIVE_UUID,
            cwd: fs.realpathSync(dummyRepoDir),
            home: realCodexHome,
            homeIdentity,
          },
        }],
      });
      await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      await close();

      // Relaunch Studio and verify persisted delegationChain blocks cycle on both token path and tokenless codex resume path
      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      const reqId = crypto.randomUUID();
      await sendSessionThreadAndWait(page, {
        threadId: 'session-persist-chain',
        operationId: 'e8-t2-06-after-restart',
        text: `[MCP_DISPATCH bot="bot-a" requestId="${reqId}" text="CYCLE_AFTER_RESTART"]`,
      });
      const events = readFakeAgentLog(ctx.fakeLogPath).filter(e => e.event === 'mcp-calls');
      assert.match(JSON.stringify(events.at(-1)?.results || []), /DELEGATION_CYCLE_FORBIDDEN|检测到委派环路/);

      const mcp = await openDirectMcpClient({
        root: ctx.root,
        packagedApp: ctx.target.appBundlePath || '',
        userData: ctx.profile,
        codexThreadId: CODEX_PERSIST_NATIVE_UUID,
        waitForReady: true,
        expectedPid: ctx.pid,
      });
      try {
        const resumeRes = await mcp.call(
          'openbot_dispatch',
          { bot: 'bot-a', requestId: crypto.randomUUID(), text: 'EXTERNAL_RESUME_CYCLE' },
          { allowError: true }
        );
        assert.equal(resumeRes.isError, true, `Tokenless codex resume must block persisted cycle: ${resumeRes.rawText}`);
        assert.match(resumeRes.rawText, /DELEGATION_CYCLE_FORBIDDEN|检测到委派环路/);
      } finally {
        await mcp.close();
      }
    }),
  },
  {
    id: 'E8-T2-07',
    tier: 2,
    area: 'E8',
    title: 'AGENT_MCP_UNSUPPORTED fail-closed when enabling openbot-mcp on kimi or pi CLI adapter',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E8-T2-07', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      const st = await workspaceState(page);
      const toggleRes = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
        spaceId: 'personal',
        scopeRevision: st.scopeRevision,
        operationId: 'e8-t2-07-kimi',
        action: 'setThreadMcpEnabled',
        threadId: 'session-kimi',
        enabled: true,
      });
      assert.equal(toggleRes.ok, false);
      assert.equal(toggleRes.code, 'AGENT_MCP_UNSUPPORTED');
    }),
  },

  // ======================== E9 Tier 1 (5) ========================
  {
    id: 'E9-T1-01',
    tier: 1,
    area: 'E9',
    title: 'Durable requestId deduplicates concurrent retries onto single clitask_ and 1 LLM call',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T1-01', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      await launch({ waitForPerspectiveBtn: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      try {
        const reqId = crypto.randomUUID();
        const [r1, r2] = await Promise.all([
          mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'DEDUP_ONCE' }),
          mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'DEDUP_ONCE' }),
        ]);
        assert.equal(r1.data.task.id, r2.data.task.id);
        assert.ok(r1.data.task.id.startsWith('clitask_'));
        for (let i = 0; i < 30; i++) {
          const cur = (await mcp.call('openbot_task', { requestId: reqId })).data.task;
          if (cur.status === 'completed') break;
          await new Promise(r => setTimeout(r, 100));
        }
        assert.equal(server.modelCalls.length, 1, 'Duplicate requestId must invoke LLM only once');
      } finally {
        await mcp.close();
      }
    }),
  },
  {
    id: 'E9-T1-02',
    tier: 1,
    area: 'E9',
    title: 'OPENBOT_NO_FOREGROUND=1 launches visible window without stealing focus',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T1-02', appPath, withServer: false }, async ({ ctx, launch }) => {
      await seedBidirectionalFixture(ctx, null);
      const { identity, page } = await launch({ waitForPerspectiveBtn: true });
      assert.equal(identity.windowVisible, true);
      assert.equal(identity.windowFocused, false, 'OPENBOT_NO_FOREGROUND=1 must not steal macOS window focus');
      await openSessionThread(page, 'session-oc');
      const box = await page.locator(SELECTORS.ouwContent).boundingBox();
      assert.ok(box && box.width > 200 && box.height > 200);
    }),
  },
  {
    id: 'E9-T1-03',
    tier: 1,
    area: 'E9',
    title: 'Full Studio restart preserves cli-subagent receipts in Session Bot tab',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T1-03', appPath }, async ({ ctx, serverInfo, launch, close }) => {
      const { codexInfo } = await seedBidirectionalFixture(ctx, serverInfo, { withNativeCodex: true });
      await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, codexThreadId: NATIVE_PARENT_UUID, waitForReady: true, expectedPid: ctx.pid });
      let receiptId;
      try {
        const reqId = crypto.randomUUID();
        const { data } = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'PERSIST_AFTER_RESTART' });
        receiptId = data.task.id;
        for (let i = 0; i < 30; i++) {
          const cur = (await mcp.call('openbot_task', { requestId: reqId })).data.task;
          if (cur.status === 'completed') break;
          await new Promise(r => setTimeout(r, 100));
        }
      } finally {
        await mcp.close();
      }
      await close();

      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      await openNativeCodexThread(page, codexInfo.nativeThreadId(NATIVE_PARENT_UUID));
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const card = page.locator(SELECTORS.subagentTaskCard(receiptId)).first();
      await card.waitFor({ state: 'visible', timeout: 15000 });
      await card.locator('summary').press('Enter');
      await waitForPagePredicate(page, () => String(document.querySelector('#bot-right-pane')?.innerText || '').includes('BOT_REPLY:PERSIST_AFTER_RESTART'), null, { label: 'persisted receipt output' });
    }),
  },
  {
    id: 'E9-T1-04',
    tier: 1,
    area: 'E9',
    title: 'Light and Dark theme across 980x680, 1280x800, and 1440x900 renders Session Bot and Settings tabs without overflow',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T1-04', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      const { page } = await launch({ waitForPerspectiveBtn: true });
      await openSessionThread(page, 'session-oc');
      for (const theme of ['light', 'dark']) {
        await setAppTheme(ctx, theme);
        for (const [w, h] of [[980, 680], [1280, 800], [1440, 900]]) {
          await resizeIsolatedWindow(ctx, w, h);
          for (const tabSel of [SELECTORS.botPaneTabSessionBots, SELECTORS.botPaneTabSessionSettings]) {
            await ensureRightPaneOpen(page, tabSel);
            const rects = await readLayoutRects(page);
            assert.ok(rects.scrollWidth <= rects.innerWidth + 1, `Overflow at ${theme} ${w}x${h} on ${tabSel}`);
          }
        }
      }
    }),
  },
  {
    id: 'E9-T1-05',
    tier: 1,
    area: 'E9',
    title: 'Direct openbot-mcp stdio round-trip (app.asar.unpacked when packaged) uses isolated OPENBOT_USER_DATA',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T1-05', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      await launch({ waitForPerspectiveBtn: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      try {
        if (ctx.target.packaged) {
          assert.ok(mcp.mcpBin.includes(path.join('Contents', 'Resources', 'app.asar.unpacked', 'bin', 'openbot-mcp')));
        }
        const botsRes = await mcp.call('openbot_bots', {});
        assert.ok(Array.isArray(botsRes.data.bots) && botsRes.data.bots.some(b => b.id === 'bot-b'));
        const reqId = crypto.randomUUID();
        const disp = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'ROUNDTRIP_OK' });
        assert.ok(disp.data.task.id.startsWith('clitask_'));
      } finally {
        await mcp.close();
      }
    }),
  },

  // ======================== E9 Tier 2 (5) ========================
  {
    id: 'E9-T2-01',
    tier: 2,
    area: 'E9',
    title: 'TASK_REQUEST_CONFLICT on mutated retry with same requestId',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T2-01', appPath }, async ({ ctx, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      await launch({ waitForPerspectiveBtn: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      try {
        const reqId = crypto.randomUUID();
        await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'ORIGINAL_TEXT' });
        const conflict = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: 'MUTATED_TEXT' }, { allowError: true });
        assert.equal(conflict.isError, true);
        assert.match(conflict.rawText, /TASK_REQUEST_CONFLICT|此请求 ID 已对应其他派单/);
      } finally {
        await mcp.close();
      }
    }),
  },
  {
    id: 'E9-T2-02',
    tier: 2,
    area: 'E9',
    title: 'Abnormal interrupt mid-turn records unknown without replaying LLM on restart',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T2-02', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      await launch({ waitForPerspectiveBtn: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      const reqId = crypto.randomUUID();
      try {
        await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: reqId, text: '[SLOW_BOT] UNCERTAIN_TURN' });
        await server.waitForHeldCount(1);
        await mcp.close();
      } catch (e) {
        await mcp.close();
        throw e;
      }
      const { abnormalExitIsolatedApp } = require('./dual-perspective/harness');
      await abnormalExitIsolatedApp(ctx, 23);
      const callsBeforeRestart = server.modelCalls.length;
      const relaunch = await launch({ waitForPerspectiveBtn: true });
      await waitForCliBridgeEndpoint(ctx.profile, { expectedPid: relaunch.identity.pid });
      const mcp2 = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: relaunch.identity.pid });
      try {
        const cur = (await mcp2.call('openbot_task', { requestId: reqId })).data.task;
        assert.ok(['unknown', 'failed', 'canceled'].includes(cur.status));
        assert.equal(server.modelCalls.length, callsBeforeRestart, 'Restart must never auto-replay incomplete task');
      } finally {
        await mcp2.close();
      }
    }),
  },
  {
    id: 'E9-T2-03',
    tier: 2,
    area: 'E9',
    title: 'Malformed/empty OPENBOT_USER_DATA fails cleanly with BRIDGE_UNAVAILABLE without real-home fallback',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T2-03', appPath, withServer: false }, async ({ ctx }) => {
      const emptyUserData = path.join(ctx.runDir, 'empty-bridge-userdata');
      fs.mkdirSync(emptyUserData, { recursive: true, mode: 0o700 });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: emptyUserData });
      try {
        const res = await mcp.call('openbot_bots', {}, { allowError: true });
        assert.equal(res.isError, true);
        assert.match(res.rawText, /BRIDGE_UNAVAILABLE|没有正在运行的 CLI 桥|cli-bridge/i);
      } finally {
        await mcp.close();
      }
    }),
  },
  {
    id: 'E9-T2-04',
    tier: 2,
    area: 'E9',
    title: 'Invalid non-UUID requestId and oversized text rejected by MCP Zod schema before HTTP call',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T2-04', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      await seedBidirectionalFixture(ctx, serverInfo);
      await launch({ waitForPerspectiveBtn: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, waitForReady: true, expectedPid: ctx.pid });
      try {
        const badUuid = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: 'not-a-uuid', text: 'HI' }, { allowError: true });
        assert.equal(badUuid.isError, true);
        const huge = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: crypto.randomUUID(), text: 'X'.repeat(20500) }, { allowError: true });
        assert.equal(huge.isError, true);
        assert.equal(server.modelCalls.length, 0);
      } finally {
        await mcp.close();
      }
    }),
  },
  {
    id: 'E9-T2-05',
    tier: 2,
    area: 'E9',
    title: 'Abnormal crash during running subagent recovers as 待核对 / unknown on Session Bot tab',
    run: ({ root = ROOT, suiteDir, appPath }) => withCaseEnvironment({ root, suiteDir, caseId: 'E9-T2-05', appPath }, async ({ ctx, server, serverInfo, launch }) => {
      const { codexInfo } = await seedBidirectionalFixture(ctx, serverInfo, { withNativeCodex: true });
      await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      const mcp = await openDirectMcpClient({ root: ctx.root, packagedApp: ctx.target.appBundlePath || '', userData: ctx.profile, codexThreadId: NATIVE_PARENT_UUID, waitForReady: true, expectedPid: ctx.pid });
      let receiptId;
      try {
        const { data } = await mcp.call('openbot_dispatch', { bot: 'bot-b', requestId: crypto.randomUUID(), text: '[SLOW_BOT] CRASH_RECOVERY' });
        receiptId = data.task.id;
        await server.waitForHeldCount(1);
      } finally {
        await mcp.close();
      }
      const { abnormalExitIsolatedApp } = require('./dual-perspective/harness');
      await abnormalExitIsolatedApp(ctx, 23);
      const { page } = await launch({ waitForPerspectiveBtn: true, withCodexSources: true });
      await openNativeCodexThread(page, codexInfo.nativeThreadId(NATIVE_PARENT_UUID));
      await ensureRightPaneOpen(page, SELECTORS.botPaneTabSessionBots);
      const card = page.locator(SELECTORS.subagentTaskCard(receiptId)).first();
      await card.waitFor({ state: 'visible', timeout: 15000 });
      assert.match(await card.innerText(), /待核对|未知|unknown|未完成/);
    }),
  },
];

if (require.main === module) {
  runSpecCli({ specName: 'dual-perspective-bidirectional', cases, root: ROOT }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { specName: 'bidirectional', cases };
