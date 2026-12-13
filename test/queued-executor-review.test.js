'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const tasksLib = require('../src/tasks');
const { ExecutorService } = require('../src/executor-service');
const { OwnerNativeBridge, guardOwnerNativeTask } = require('../src/owner-native-bridge');
const { CliBridge } = require('../src/cli-bridge');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
const { emptyAcpReply } = require('../src/agent-error-remediation');
const { REVIEW_CODE, REVIEW_MESSAGE, needsReview, projectQueueState } = require('../src/executor-queue-state');
const { registerBotsTasksIpc } = require('../src/main-domains/ipc-bots-tasks');
const { createTaskExecutionDomain } = require('../src/main-domains/task-execution');

const execFileAsync = promisify(execFile);
const BIN_OPENBOT = path.resolve(__dirname, '../bin/openbot');
const OWNER = { kind: 'owner' };

async function until(check, label = 'condition') {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function makeHarness(t, { initialBots, onRun } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-queued-review-')));
  const workspace = path.join(dir, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  const tasksFile = path.join(dir, 'tasks.json');
  const stateFile = path.join(dir, 'state.json');

  let state = {
    version: 6,
    primaryBotId: 'kimi_code',
    bots: initialBots || [
      {
        id: 'kimi_code',
        name: 'Kimi Code Bot',
        avatar: 'kimi',
        color: '#242a35',
        agent: { id: 'kimi', transport: 'acp', model: 'kimi-code/kimi-for-coding' },
        executorBinding: { schema: 1, executorId: 'agent:kimi', transport: 'acp', model: 'kimi-code/kimi-for-coding', generation: 1, revision: 0 },
        executionLocation: 'local',
        files: [],
        skills: [],
      },
      {
        id: 'codex_healthy',
        name: 'Codex Healthy Bot',
        avatar: 'codex',
        color: '#4169d8',
        agent: { id: 'codex', transport: 'appserver', model: 'gpt-6.1-codex' },
        executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'gpt-6.1-codex', generation: 1, revision: 0 },
        executionLocation: 'local',
        files: [],
        skills: [],
      },
    ],
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  const getBot = id => state.bots.find(b => b.id === id);
  const serviceConfig = () => ({
    catalog: {
      bindingForBot: bot => bot.executorBinding || { executorId: 'agent:' + bot.agent.id, transport: bot.agent.transport, model: bot.agent.model || '' },
      preflight: async binding => ({
        id: binding.executorId,
        kind: 'native',
        agent: { id: binding.executorId.replace(/^agent:/, ''), transport: binding.transport || 'acp', model: binding.model || '' },
        transport: binding.transport || 'acp',
      }),
    },
    getState: () => state,
    commitState: next => {
      state = structuredClone(next);
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
      return { ok: true };
    },
    authorize: () => true,
    checkpoint: async bot => ({ botId: bot.id }),
    closeSessions: async () => {},
  });

  let executorService = new ExecutorService(serviceConfig());
  const inspectExecutor = id => executorService.inspect(id);
  const runCalls = [];

  const createBoard = runnerOverride => new tasksLib.TaskBoard({
    preserveUnstartedQueued: true,
    concurrencyKey: task => 'bot:' + task.botId,
    canStart: task => {
      const bot = getBot(task.botId) || { id: task.botId };
      return !needsReview(bot, inspectExecutor);
    },
    persist: rows => {
      fs.writeFileSync(tasksFile, JSON.stringify(rows, null, 2));
    },
    runner: runnerOverride || (async (task, ctx) => {
      runCalls.push({ id: task.id, botId: task.botId, instruction: task.instruction });
      return executorService.run({ botId: task.botId, runId: task.id, signal: ctx.signal }, async lease => {
        lease.dispatch.markSent({ kind: 'harness-start' });
        if (typeof onRun === 'function') return onRun(task, ctx, lease);
        return { text: 'OK:' + task.instruction };
      });
    }),
  });

  let board = createBoard();
  const dispatch = (request, trustedId, trustedNative) => {
    const bot = getBot(request.botId);
    const task = tasksLib.newTask({
      id: trustedId,
      botId: bot.id,
      botName: bot.name,
      agentId: bot.agent.id,
      transport: bot.executorBinding.transport,
      model: bot.agent.model || '',
      instruction: request.instruction,
      prompt: request.instruction,
      requestId: request.requestId,
      cwd: trustedNative.workspace.cwd,
      dispatchSource: 'user',
      timeoutMs: 10000,
    });
    task.ownerNative = structuredClone(trustedNative);
    guardOwnerNativeTask(task, bot);
    board.enqueue(task);
    return { ok: true, task: tasksLib.publicTask(task) };
  };

  let adapter = new OwnerNativeBridge({ getBot, board, dispatch, inspectExecutor });
  const grantToken = 'obsvc_' + 'r'.repeat(40);
  let bridge = new CliBridge({
    home: dir,
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    getState: () => state,
    availabilityForBot: bot => (bot.agent ? 'CLI_ACP_UNSUPPORTED' : ''),
    nativeAdapter: adapter,
    grantAuthorizations: () => [{
      grantId: 'review-grant',
      botId: 'kimi_code',
      scopes: ['bot:read', 'bot:invoke', 'bot:cancel'],
      tokenHash: createHash('sha256').update(grantToken).digest('hex'),
    }],
    loadExecutor: () => class {
      execute() { throw new Error('native workspace tasks must not fall back to DSH text facade'); }
      close() {}
    },
  });

  t.after(async () => {
    await bridge.close().catch(() => {});
    board.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const startMcp = async () => {
    const status = await bridge.start();
    const token = fs.readFileSync(path.join(dir, 'cli-bridge', 'token'), 'utf8').trim();
    const call = async (method, route, body, auth = token) => {
      const response = await fetch(`http://127.0.0.1:${status.port}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = await response.json();
      if (!response.ok) throw Object.assign(new Error(payload?.message || 'request failed'), { code: payload?.code, status: response.status });
      return payload;
    };
    const server = createOpenBotMcpServer({ client: { call }, codexThreadId: null });
    const mcpClient = new Client({ name: 'queued-review-test', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    t.after(async () => {
      await mcpClient.close().catch(() => {});
      await server.close().catch(() => {});
    });
    return { status, token, call, mcpClient, server };
  };

  return {
    dir,
    workspace,
    tasksFile,
    stateFile,
    grantToken,
    runCalls,
    getState: () => state,
    setState: next => { state = next; fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); },
    getBot,
    getBoard: () => board,
    getService: () => executorService,
    getAdapter: () => adapter,
    getBridge: () => bridge,
    inspectExecutor,
    startMcp,
    recreateAfterRestart: runnerOverride => {
      board.close();
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      executorService = new ExecutorService(serviceConfig());
      board = createBoard(runnerOverride);
      const savedRows = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
      board.load(savedRows);
      adapter = new OwnerNativeBridge({ getBot, board, dispatch, inspectExecutor: id => executorService.inspect(id) });
      return { executorService, board, adapter };
    },
  };
}

test('task queued before prior ACP_EMPTY_REPLY failure stays unstarted with queueBlock, separates from ordinary queued, stops CLI/MCP spin-wait, and preserves duplicate/original-ID lookups', { timeout: 25000 }, async t => {
  let releaseKimiFirst, releaseCodexFirst;
  const kimiFirstEntered = new Promise(resolve => {
    releaseKimiFirst = null;
    t._onKimiFirst = resolve;
  });
  const kimiFirstGate = new Promise(resolve => { releaseKimiFirst = resolve; });
  const codexFirstGate = new Promise(resolve => { releaseCodexFirst = resolve; });
  t.after(() => { releaseKimiFirst?.(); releaseCodexFirst?.(); });

  const h = makeHarness(t, {
    onRun: async task => {
      if (task.botId === 'kimi_code' && task.instruction === 'turn-1-empty-acp') {
        t._onKimiFirst();
        await kimiFirstGate;
        throw emptyAcpReply('kimi');
      }
      if (task.botId === 'codex_healthy' && task.instruction === 'healthy-1') {
        await codexFirstGate;
        return { text: 'CODEX_1_DONE' };
      }
      return { text: 'DONE:' + task.instruction };
    },
  });

  const { call, mcpClient } = await h.startMcp();

  // 1. Start Task 1 on Kimi, queue Task 2 on Kimi BEFORE Task 1 fails, and queue a normal task on healthy Codex Bot.
  const req1 = randomUUID();
  const req2 = randomUUID();
  const reqH1 = randomUUID();
  const reqH2 = randomUUID();

  const first = await h.getBridge().dispatch({ bot: 'Kimi Code Bot', text: 'turn-1-empty-acp', workspace: h.workspace, requestId: req1 }, OWNER);
  await kimiFirstEntered;

  const second = await h.getBridge().dispatch({ bot: 'Kimi Code Bot', text: 'turn-2-queued-before-failure', workspace: h.workspace, requestId: req2 }, OWNER);
  assert.equal(second.status, 'queued');
  assert.equal(second.queueBlock, undefined, 'queued task behind a running turn is ordinary queued before prior turn fails');

  await h.getBridge().dispatch({ bot: 'Codex Healthy Bot', text: 'healthy-1', workspace: h.workspace, requestId: reqH1 }, OWNER);
  const healthyQueued = await h.getBridge().dispatch({ bot: 'Codex Healthy Bot', text: 'healthy-2', workspace: h.workspace, requestId: reqH2 }, OWNER);
  assert.equal(healthyQueued.status, 'queued');
  assert.equal(healthyQueued.queueBlock, undefined);

  // Also test MCP sync wait stopping immediately once Task 1 fails while Task 3 (submitted right before failure) is waiting!
  const syncDispatchPromise = mcpClient.callTool({
    name: 'openbot_dispatch',
    arguments: { bot: 'Kimi Code Bot', text: 'turn-3-sync-waiting', workspace: h.workspace, waitSeconds: 30 },
  });
  await until(() => h.getBoard().list('kimi_code').some(task => task.instruction === 'turn-3-sync-waiting'), 'sync task enqueued');

  // 2. Now Task 1 fails with ACP_EMPTY_REPLY -> ExecutorService locks kimi_code as unknown!
  releaseKimiFirst();
  await until(() => h.getBoard().get(first.id).status === 'failed', 'task 1 settled failed');
  assert.equal(h.getService().inspect('kimi_code').state.status, 'unknown');
  assert.equal(h.getService().inspect('kimi_code').state.reason, 'ACP_EMPTY_REPLY');
  assert.equal(h.getBoard().get(first.id).completionStatus, 'unknown');
  assert.equal(h.getBoard().get(first.id).errorCode, 'ACP_EMPTY_REPLY');

  // Sync MCP openbot_dispatch MUST stop spin-wait immediately (well under 30s!) and surface queueBlock!
  const syncStartedAt = Date.now();
  const syncRes = await syncDispatchPromise;
  assert.ok(Date.now() - syncStartedAt < 5000, 'MCP waitForTerminal must stop spin-wait immediately when task becomes review-blocked');
  assert.equal(syncRes.isError, undefined);
  assert.equal(syncRes.structuredContent.task.status, 'queued');
  assert.deepEqual(syncRes.structuredContent.task.queueBlock, { code: REVIEW_CODE, action: 'review-previous', started: false });
  assert.equal(syncRes.structuredContent.task.errorCode, REVIEW_CODE);
  assert.equal(syncRes.structuredContent.task.activity.phase, 'awaiting-review');

  // Verify Task 2 NEVER started and disk persistence was NOT polluted with queueBlock or Task 1's details.
  const rawTask2 = h.getBoard().get(second.id);
  assert.equal(rawTask2.status, 'queued');
  assert.equal(rawTask2.startedAt, 0);
  assert.equal(h.runCalls.filter(c => c.botId === 'kimi_code').length, 1, 'queued tasks behind unknown prior turn must never start');
  const persistedRows = JSON.parse(fs.readFileSync(h.tasksFile, 'utf8'));
  const persistedTask2 = persistedRows.find(row => row.id === second.id);
  assert.equal(persistedTask2.queueBlock, undefined, 'queueBlock must be live projection, never persisted on task row');
  assert.equal(persistedTask2.errorCode, undefined);
  assert.equal(JSON.stringify(persistedTask2).includes(first.id), false, 'must not copy prior turn ID into queued task');

  // 3. Compare projected review-blocked Task 2 vs ordinary queued healthyQueued across Bridge, Status, Bots, MCP, and CLI!
  const task2View = h.getBridge().task(second.id, OWNER);
  assert.equal(task2View.status, 'queued');
  assert.deepEqual(task2View.queueBlock, { code: REVIEW_CODE, action: 'review-previous', started: false });
  assert.equal(task2View.statusText, '待核对');
  assert.equal(task2View.errorCode, REVIEW_CODE);
  assert.equal(task2View.errorMessage, REVIEW_MESSAGE);
  assert.equal(task2View.activity.phase, 'awaiting-review');

  const healthyView = h.getBridge().task(healthyQueued.id, OWNER);
  assert.equal(healthyView.status, 'queued');
  assert.equal(healthyView.queueBlock, undefined);
  assert.notEqual(healthyView.activity.phase, 'awaiting-review');

  const bridgeStatus = h.getBridge().status(OWNER);
  assert.equal(bridgeStatus.blocked, 2, 'both unstarted Kimi tasks are counted as blocked, not active');
  assert.equal(bridgeStatus.active, 2, 'only healthy Codex running + queued tasks count as active');

  // Owner vs grant visibility for review-blocked Bot
  const ownerKimiBot = h.getBridge().bots(OWNER).find(b => b.id === 'kimi_code');
  assert.equal(ownerKimiBot.available, false);
  assert.equal(ownerKimiBot.workspaceAvailable, false);
  assert.equal(ownerKimiBot.reason, REVIEW_CODE);
  assert.equal(ownerKimiBot.action, 'review-previous');
  assert.equal(ownerKimiBot.message, REVIEW_MESSAGE);

  const grantBotsRes = await call('GET', '/v1/bots', undefined, h.grantToken);
  assert.equal(grantBotsRes.bots.length, 1);
  assert.equal(grantBotsRes.bots[0].available, false);
  assert.equal(grantBotsRes.bots[0].reason, 'BOT_UNAVAILABLE');
  assert.equal(grantBotsRes.bots[0].action, undefined);
  assert.equal(grantBotsRes.bots[0].message, undefined);

  // MCP openbot_bots surfaces action + message for review-blocked bot
  const mcpBots = await mcpClient.callTool({ name: 'openbot_bots', arguments: { bot: 'Kimi Code Bot' } });
  assert.equal(mcpBots.structuredContent.bots[0].reason, REVIEW_CODE);
  assert.equal(mcpBots.structuredContent.bots[0].action, 'review-previous');
  assert.equal(mcpBots.structuredContent.bots[0].message, REVIEW_MESSAGE);

  // 4. Duplicate submission, conflict rejection, new submission refusal, and original-ID lookup while blocked!
  const dupByMcp = await mcpClient.callTool({
    name: 'openbot_dispatch',
    arguments: { bot: 'Kimi Code Bot', text: 'turn-2-queued-before-failure', workspace: h.workspace, requestId: req2 },
  });
  assert.equal(dupByMcp.isError, undefined, 'idempotent retry with original requestId must return original receipt even while blocked');
  assert.equal(dupByMcp.structuredContent.task.id, second.id);
  assert.deepEqual(dupByMcp.structuredContent.task.queueBlock, { code: REVIEW_CODE, action: 'review-previous', started: false });

  await assert.rejects(
    h.getBridge().dispatch({ bot: 'Kimi Code Bot', text: 'DIFFERENT_TEXT', workspace: h.workspace, requestId: req2 }, OWNER),
    { code: 'TASK_REQUEST_CONFLICT' }
  );

  const newReqBlocked = await mcpClient.callTool({
    name: 'openbot_dispatch',
    arguments: { bot: 'Kimi Code Bot', text: 'brand-new-request', workspace: h.workspace, requestId: randomUUID() },
  });
  assert.equal(newReqBlocked.isError, true, 'new request must be refused while prior turn needs review');
  assert.match(newReqBlocked.content[0].text, /核查上一轮|EXECUTOR_OUTCOME_UNKNOWN/);
  assert.equal(h.getBoard().list('kimi_code').length, 3, 'refused dispatch must not enqueue a new task');

  // Original-ID lookups via MCP openbot_task (by id and by requestId)
  const lookupById = await mcpClient.callTool({ name: 'openbot_task', arguments: { id: second.id } });
  assert.equal(lookupById.structuredContent.task.id, second.id);
  assert.equal(lookupById.structuredContent.task.queueBlock.code, REVIEW_CODE);
  const lookupByReq = await mcpClient.callTool({ name: 'openbot_task', arguments: { requestId: req2 } });
  assert.equal(lookupByReq.structuredContent.task.id, second.id);
  assert.equal(lookupByReq.structuredContent.task.queueBlock.code, REVIEW_CODE);

  // 5. Real bin/openbot CLI stops spin-wait immediately with exit code 3 and truthful copy!
  const cliWaitStart = Date.now();
  await assert.rejects(
    execFileAsync(process.execPath, [BIN_OPENBOT, '--home', h.dir, 'wait', second.id, '--timeout', '30']),
    error => {
      assert.equal(error.code, 3);
      assert.match(error.stdout, /待核对 · 尚未启动/);
      assert.match(error.stdout, /EXECUTOR_OUTCOME_UNKNOWN/);
      return true;
    }
  );
  assert.ok(Date.now() - cliWaitStart < 5000, 'bin/openbot wait must stop spin-wait immediately on review-blocked task');

  await assert.rejects(
    execFileAsync(process.execPath, [BIN_OPENBOT, '--home', h.dir, 'wait', second.id, '--timeout', '30', '--json']),
    error => {
      assert.equal(error.code, 3);
      const parsed = JSON.parse(error.stdout);
      assert.equal(parsed.id, second.id);
      assert.equal(parsed.status, 'queued');
      assert.equal(parsed.queueBlock.code, REVIEW_CODE);
      return true;
    }
  );

  const cliTasks = await execFileAsync(process.execPath, [BIN_OPENBOT, '--home', h.dir, 'tasks']);
  assert.match(cliTasks.stdout, /待核对 · 尚未启动 · 请在 Bot Studio 核查上一轮/);
  const cliTask = await execFileAsync(process.execPath, [BIN_OPENBOT, '--home', h.dir, 'task', second.id]);
  assert.match(cliTask.stdout, /state: 待核对 · 尚未启动/);
  const cliBots = await execFileAsync(process.execPath, [BIN_OPENBOT, '--home', h.dir, 'bots']);
  assert.match(cliBots.stdout, /核查上一轮/);
  const cliBot = await execFileAsync(process.execPath, [BIN_OPENBOT, '--home', h.dir, 'bot', 'kimi_code']);
  assert.match(cliBot.stdout, /核查上一轮/);
  const cliStatus = await execFileAsync(process.execPath, [BIN_OPENBOT, '--home', h.dir, 'status']);
  assert.match(cliStatus.stdout, /blocked:\s+2 待核对 · 尚未启动/);

  releaseCodexFirst();
  await until(() => h.getBoard().get(healthyQueued.id).status === 'done', 'healthy bot tasks finish normally');
});

test('restart recovery preserves unstarted queued task without auto-start, blocks executors:resolve until canceled, and allows clean recovery after cancel + unlock', { timeout: 25000 }, async t => {
  let releaseFirst;
  const firstEntered = new Promise(resolve => { t._onEntered = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  t.after(() => releaseFirst?.());

  const h = makeHarness(t, {
    onRun: async task => {
      if (task.instruction === 'turn-1-unknown') {
        t._onEntered();
        await firstGate;
        throw emptyAcpReply('kimi');
      }
      return { text: 'FRESH_OK:' + task.instruction };
    },
  });

  const req1 = randomUUID();
  const req2 = randomUUID();
  const first = await h.getBridge().dispatch({ bot: 'Kimi Code Bot', text: 'turn-1-unknown', workspace: h.workspace, requestId: req1 }, OWNER);
  await firstEntered;
  const second = await h.getBridge().dispatch({ bot: 'Kimi Code Bot', text: 'turn-2-stale-queued', workspace: h.workspace, requestId: req2 }, OWNER);
  releaseFirst();
  await until(() => h.getBoard().get(first.id).status === 'failed', 'first turn failed unknown');
  assert.equal(h.getBoard().get(second.id).status, 'queued');
  assert.equal(h.getBoard().get(second.id).startedAt, 0);

  // Case A: Restart with persisted executorState.status === 'unknown'
  const restartedRuns = [];
  const restarted = h.recreateAfterRestart(async (task, ctx) => {
    restartedRuns.push(task.id);
    return restarted.executorService.run({ botId: task.botId, runId: task.id, signal: ctx.signal }, async lease => {
      lease.dispatch.markSent({ kind: 'harness-start' });
      return { text: 'AFTER_UNLOCK_OK:' + task.instruction };
    });
  });
  restarted.board.pump();
  await delay(40);

  // Unstarted queued task must remain queued (NOT falsely marked interrupted) and must NEVER auto-start!
  assert.equal(restarted.board.get(second.id).status, 'queued');
  assert.equal(restarted.board.get(second.id).startedAt, 0);
  assert.equal(restartedRuns.length, 0);
  const afterRestartView = restarted.adapter.get(second.id, OWNER);
  assert.equal(afterRestartView.status, 'queued');
  assert.deepEqual(afterRestartView.queueBlock, { code: REVIEW_CODE, action: 'review-previous', started: false });
  assert.equal(restarted.adapter.findByRequestId(req2, OWNER).queueBlock.code, REVIEW_CODE);

  // Wire actual registerBotsTasksIpc to verify executors:resolve blocks while unstarted queued task exists!
  const handlers = new Map();
  const stateUpdates = [];
  registerBotsTasksIpc({
    handle: (name, fn) => handlers.set(name, fn),
    ctx: {
      assertExecutionOpen() {},
      trackExecution: promise => promise,
      settingsCommitContext: { assertCurrent() {} },
      taskOwnerStore: { assertCurrent() {} },
      readOnlyRemoteTask: () => false,
      workbenchTasks: () => restarted.board.list().map(task => tasksLib.publicTaskWithOutcome(
        task, h.getBot(task.botId), id => restarted.executorService.inspect(id)
      )),
      remoteTaskProjection: { truncated: false },
      board: restarted.board,
      executorService: restarted.executorService,
      tasksLib,
      supervisor: null,
      get currentState() { return h.getState(); },
      sendWorkbench: (channel, payload) => stateUpdates.push({ channel, payload }),
      schedulePrimaryInbox() {},
    },
  });

  const inspectInfo = restarted.executorService.inspect('kimi_code');
  const resolveReq = {
    botId: 'kimi_code',
    expectedRevision: inspectInfo.binding.revision,
    runId: inspectInfo.state.runId,
    note: 'Verified previous turn had no side effects',
    confirmed: true,
  };
  const blockedResolve = await handlers.get('executors:resolve')({}, resolveReq);
  assert.equal(blockedResolve.ok, false);
  assert.equal(blockedResolve.code, 'EXECUTOR_QUEUED_REVIEW_REQUIRED');
  assert.match(blockedResolve.message, /取消旧任务/);
  assert.equal(restarted.executorService.inspect('kimi_code').state.status, 'unknown');
  assert.equal(restartedRuns.length, 0);

  // Cancel stale queued task -> clears queueBlock, repeated cancel stays idempotent, still 0 runs!
  const cancelRes = restarted.adapter.cancel(second.id, OWNER);
  assert.equal(cancelRes.status, 'canceled');
  assert.equal(cancelRes.queueBlock, undefined);
  assert.equal(restarted.adapter.cancel(second.id, OWNER).status, 'canceled');
  assert.equal(restartedRuns.length, 0);

  // Now executors:resolve succeeds -> unlocks bot cleanly without ever starting canceled Task 2!
  const resolved = await handlers.get('executors:resolve')({}, resolveReq);
  assert.equal(resolved.ok, true);
  assert.equal(restarted.executorService.inspect('kimi_code').state.status, 'idle');
  await delay(30);
  assert.equal(restarted.board.get(second.id).status, 'canceled');
  assert.equal(restartedRuns.length, 0);

  // Fresh task submitted AFTER cancel + unlock runs and completes cleanly!
  const fresh = restarted.adapter.submit({
    botId: 'kimi_code',
    text: 'fresh-after-unlock',
    workspace: h.workspace,
    requestId: randomUUID(),
  }, OWNER);
  await until(() => restarted.board.get(fresh.id).status === 'done', 'fresh task completes after unlock');
  assert.equal(restarted.board.get(fresh.id).output, 'AFTER_UNLOCK_OK:fresh-after-unlock');
  assert.deepEqual(restartedRuns, [fresh.id]);

  // Case B: Restart when persisted executorState.status was 'running' (crash mid-turn) also projects queueBlock!
  const crashState = structuredClone(h.getState());
  crashState.bots[0].executorState = {
    status: 'running',
    runId: 'crashed-turn-1',
    startedAt: Date.now() - 5000,
    updatedAt: Date.now() - 5000,
  };
  h.setState(crashState);
  const queuedBeforeCrash = tasksLib.newTask({
    id: 'ownernative_crash_queued',
    botId: 'kimi_code',
    botName: 'Kimi Code Bot',
    agentId: 'kimi',
    transport: 'acp',
    model: 'kimi-code/kimi-for-coding',
    instruction: 'queued-before-crash',
    prompt: 'queued-before-crash',
    cwd: h.workspace,
    dispatchSource: 'user',
  });
  queuedBeforeCrash.ownerNative = { version: 1, workspace: { cwd: h.workspace } };
  fs.writeFileSync(h.tasksFile, JSON.stringify([queuedBeforeCrash], null, 2));

  const crashRuns = [];
  const afterCrash = h.recreateAfterRestart(async task => { crashRuns.push(task.id); return { text: 'MUST_NOT_RUN' }; });
  afterCrash.board.pump();
  await delay(40);
  assert.equal(crashRuns.length, 0, 'crash-restarted running executor must inspect as unknown and block queued tasks');
  assert.equal(afterCrash.executorService.inspect('kimi_code').state.status, 'unknown');
  const crashQueuedView = afterCrash.adapter.get('ownernative_crash_queued', OWNER);
  assert.equal(crashQueuedView.status, 'queued');
  assert.deepEqual(crashQueuedView.queueBlock, { code: REVIEW_CODE, action: 'review-previous', started: false });
});

test('desktop dispatchOwnerTask refuses new dispatch during review while preserving duplicate requestId receipt with queueBlock', async t => {
  const existing = tasksLib.newTask({
    id: 'desktop_queued_1',
    botId: 'kimi_code',
    botName: 'Kimi Code Bot',
    requestId: 'desktop-req-1',
    instruction: 'queued desktop task',
    prompt: 'queued desktop task',
    status: 'queued',
  });
  const kimiBot = {
    id: 'kimi_code',
    name: 'Kimi Code Bot',
    executionLocation: 'local',
    executorState: { status: 'unknown', reason: 'ACP_EMPTY_REPLY' },
  };
  const board = new tasksLib.TaskBoard({ persist() {} });
  board.tasks = [existing];
  t.after(() => board.close());

  const domain = createTaskExecutionDomain({
    assertExecutionOpen() {},
    assertWorkspaceDispatch() {},
    botById: id => (id === 'kimi_code' ? kimiBot : null),
    currentState: { bots: [kimiBot] },
    board,
    tasksLib,
    executorService: { inspect: () => ({ state: { status: 'unknown' } }) },
  });

  // Duplicate requestId returns existing receipt WITH live queueBlock projection!
  const dup = domain.dispatchOwnerTask({ botId: 'kimi_code', instruction: 'queued desktop task', requestId: 'desktop-req-1' });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.task.id, 'desktop_queued_1');
  assert.equal(dup.task.status, 'queued');
  assert.deepEqual(dup.task.queueBlock, { code: REVIEW_CODE, action: 'review-previous', started: false });
  assert.equal(dup.task.statusText, '待核对');

  // New requestId is refused cleanly with REVIEW_CODE!
  const refused = domain.dispatchOwnerTask({ botId: 'kimi_code', instruction: 'new desktop task', requestId: 'desktop-req-2' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, REVIEW_CODE);
  assert.equal(refused.message, REVIEW_MESSAGE);
  assert.equal(board.list().length, 1);

  // Node bots are never falsely blocked by local executor projection
  const nodeTask = tasksLib.publicTask(tasksLib.newTask({ id: 'node_q', botId: 'node_bot', status: 'queued', instruction: 'remote' }));
  const nodeBot = { id: 'node_bot', executionLocation: 'node', executorState: { status: 'unknown' } };
  assert.equal(projectQueueState(nodeTask, nodeBot).queueBlock, undefined);
});
