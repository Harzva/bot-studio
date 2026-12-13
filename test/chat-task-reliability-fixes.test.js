'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const contextLib = require('../src/context');
const compactLib = require('../src/context-compact');
const tasksLib = require('../src/tasks');
const superbotLib = require('../src/superbot-thread');
const { ExecutorService } = require('../src/executor-service');

test('Chat reliability fixes: context assembly filters error/empty messages, respects agentSessionResetIndex, normalizes string summary, and annotates cross-executor history (C04, C20, C22, C25, C33)', () => {
  const bot = {
    id: 'qa_chat',
    name: 'QA Chat',
    model: 'codex-mini',
    agent: { id: 'codex', transport: 'cli' },
    summary: 'Legacy string summary of earlier turns',
    agentSessionResetIndex: 1,
    messages: [
      { id: 'm0', role: 'user', text: 'pre-reset message that should be excluded' },
      { id: 'm1', role: 'user', text: '请记住口令 ALPHA-7749' },
      { id: 'm2', role: 'bot', text: '好的，已记住 ALPHA-7749', model: 'deepseek-chat' },
      { id: 'm3', role: 'error', error: true, text: '调用失败：HTTP 401 Unauthorized' },
      { id: 'm4', role: 'bot', text: '（这次没有返回内容）', emptyResponse: true },
      { id: 'm5', role: 'user', text: '刚才的口令是什么？' }
    ]
  };

  const assembled = contextLib.assemble(bot, { maxTokens: 8000 });
  const contents = assembled.messages.map(m => m.content).join('\n');
  assert(!contents.includes('pre-reset message'), 'messages before agentSessionResetIndex are excluded');
  assert(!contents.includes('HTTP 401 Unauthorized'), 'error messages are never injected into model context');
  assert(!contents.includes('这次没有返回内容'), 'empty response placeholders are never injected into model context');
  assert(contents.includes('[历史回复来源：deepseek-chat]'), 'cross-executor assistant messages carry model provenance');
  assert(contents.includes('Legacy string summary of earlier turns'), 'string bot.summary is normalized without crashing');

  const compacted = compactLib.desktopConversationMessages(bot, assembled.messages);
  const compactTexts = compacted.map(m => m.content || m.text || '').join('\n');
  assert(!compactTexts.includes('pre-reset message'));
  assert(!compactTexts.includes('HTTP 401 Unauthorized'));
  assert(!compactTexts.includes('这次没有返回内容'));
});

test('Task reliability fixes: instruction/output/attachment limits, requestId idempotency, cancelPending projection, unknown-state queue guard, and restart preservation of unstarted queued tasks (T08, T09, T12, T17, T18, T23#2, T28, T29)', async () => {
  assert.equal(tasksLib.LIMITS.maxInstruction, 24000, 'maxInstruction raised to 24000 (T08)');
  assert.equal(tasksLib.LIMITS.maxOutput, 100000, 'maxOutput raised to 100000 (T23#2 / T41)');

  const longInstruction = 'A'.repeat(6500) + '-SENTINEL-T08';
  const twelveAttachments = Array.from({ length: 12 }, (_, i) => `file-${i + 1}.txt`);
  const t = tasksLib.newTask({
    botId: 'qa_worker_a',
    botName: 'Worker A',
    agentId: 'kimi',
    agentName: 'Kimi',
    transport: 'cli',
    title: 'Long & Multi-Attach',
    instruction: longInstruction,
    attach: twelveAttachments,
    requestId: 'treq_test_123'
  });

  assert.equal(t.instruction.length, longInstruction.length, '6500-char instruction is not truncated');
  assert(t.instruction.endsWith('-SENTINEL-T08'));
  assert.equal(t.attach.length, 12, 'up to 20 attachments are preserved');
  assert.equal(tasksLib.publicTask(t).requestId, 'treq_test_123', 'requestId is exposed on publicTask');

  // Verify T28: preserveUnstartedQueued keeps unstarted queued tasks as queued across restart while marking started tasks as interrupted
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-tasks-fix-'));
  let releaseRunner;
  const runnerPromise = new Promise(resolve => { releaseRunner = resolve; });
  const blockedBots = new Set();

  const board = new tasksLib.TaskBoard({
    save: () => {},
    notify: () => {},
    preserveUnstartedQueued: true,
    canStart: task => !blockedBots.has(task.botId),
    runner: async (task) => {
      if (task.title === 'HOLD') await runnerPromise;
      if (task.title === 'PARTIAL-FAIL') {
        throw Object.assign(new Error('CLI exited with code 2'), {
          partialOutput: 'partial stdout before exit',
          partialFiles: ['partial.txt']
        });
      }
      return { text: 'ok' };
    }
  });

  board.load([
    {
      id: 'task_started_1',
      botId: 'qa_worker_a',
      botName: 'Worker A',
      agentId: 'kimi',
      transport: 'cli',
      title: 'Started before crash',
      instruction: 'run',
      status: 'running',
      startedAt: Date.now() - 5000,
      createdAt: Date.now() - 6000
    },
    {
      id: 'task_unstarted_2',
      botId: 'qa_worker_b',
      botName: 'Worker B',
      agentId: 'kimi',
      transport: 'cli',
      title: 'Unstarted queued task',
      instruction: 'run',
      status: 'queued',
      startedAt: 0,
      createdAt: Date.now() - 4000
    }
  ]);

  assert.equal(board.get('task_started_1').status, 'interrupted', 'running task becomes interrupted on reload');
  assert.equal(board.get('task_unstarted_2').status, 'queued', 'unstarted queued task remains queued on reload (T28)');

  // Block qa_worker_b via canStart (T18) and verify pump() does not start task_unstarted_2 while blocked
  blockedBots.add('qa_worker_b');
  board.pump();
  assert.equal(board.get('task_unstarted_2').status, 'queued', 'canStart prevents starting queued task while Bot is in unknown state (T18)');

  // Test T17: cancelPending while live runner has not exited yet
  const holdTask = tasksLib.newTask({
    id: 'task_hold_t17',
    botId: 'qa_worker_a',
    botName: 'Worker A',
    agentId: 'kimi',
    transport: 'cli',
    title: 'HOLD',
    instruction: 'hold'
  });
  board.enqueue(holdTask);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(board.get('task_hold_t17').status, 'running');

  const cancelRes = board.cancel('task_hold_t17');
  assert.equal(cancelRes.ok, true);
  const pubDuringDrain = tasksLib.publicTask(board.get('task_hold_t17'));
  assert.equal(pubDuringDrain.cancelPending, true, 'cancelPending is true while child process is still exiting (T17)');
  assert.equal(pubDuringDrain.statusText, '停止中…');

  releaseRunner();
  await new Promise(r => setTimeout(r, 20));
  const pubAfterDrain = tasksLib.publicTask(board.get('task_hold_t17'));
  assert.equal(pubAfterDrain.cancelPending, undefined, 'cancelPending cleared once runner finishes');
  assert.equal(pubAfterDrain.status, 'canceled');

  // Test T29: partialOutput and partialFiles preserved on failed task
  const failTask = tasksLib.newTask({
    id: 'task_fail_t29',
    botId: 'qa_worker_a',
    botName: 'Worker A',
    agentId: 'kimi',
    transport: 'cli',
    title: 'PARTIAL-FAIL',
    instruction: 'fail'
  });
  board.enqueue(failTask);
  await new Promise(r => setTimeout(r, 30));
  const failedPub = tasksLib.publicTask(board.get('task_fail_t29'));
  assert.equal(failedPub.status, 'failed');
  assert(failedPub.preview.includes('partial stdout before exit'), 'partial stdout preserved on failed task (T29)');
  assert(failedPub.error.includes('partial.txt'), 'partial workspace files noted on failed task (T29)');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Super mode config remains valid and a bare outcomeUnknown:false never releases an executor (T30#1, T31, C26)', async () => {
  const cfg = superbotLib.validateConfig({
    enabled: true,
    maxActiveThreads: 40,
    updatedAt: '2026-11-10T12:00:00.000Z'
  });
  assert.equal(cfg.enabled, true, 'validateConfig accepts updatedAt field written by superbot:set-enabled (T30#1 / T44)');
  assert.equal(cfg.maxActiveThreads, 40);

  // A bare adapter error flag is not mechanical not-sent or native-terminal evidence.
  let botState = {
    id: 'bot_acp',
    name: 'ACP Bot',
    agent: { id: 'codebuddy', transport: 'acp' },
    executorBinding: { schema: 1, executorId: 'agent:codebuddy', transport: 'acp', model: '', revision: 1, generation: 1 }
  };
  const svc = new ExecutorService({
    catalog: {
      bindingForBot: b => b.executorBinding,
      preflight: () => ({}),
      prepareSwitch: () => ({})
    },
    getState: () => ({ bots: [botState] }),
    commitState: next => { botState = next.bots[0]; return { ok: true }; },
    authorize: () => true,
    checkpoint: async () => ({ sha256: 'abc', entries: 0, bytes: 0 })
  });

  let calls = 0;
  await assert.rejects(
    () => svc.run({ botId: 'bot_acp', runId: 'run_auth_fail' }, async () => {
      calls++;
      throw Object.assign(new Error('Authentication required'), {
        code: 'ACP_AUTH_REQUIRED',
        outcomeUnknown: false
      });
    }),
    err => err.code === 'ACP_AUTH_REQUIRED' && err.completionStatus === 'unknown'
  );
  assert.equal(svc.inspect('bot_acp').state.status, 'unknown');
  await assert.rejects(svc.run({ botId: 'bot_acp', runId: 'run_again' }, async () => { calls++; }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal(calls, 1, 'the ambiguous run is not automatically replayed');
});

test('Settings UI: Sidebar Bot avatar size (小/中/大) and separated App Connections tabs (应用连接 / 插件与组件 / 消息与设备)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const dialogsJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-dialogs.js'), 'utf8');

  // Verify Sidebar Bot avatar size (小 / 中 / 大) radio buttons
  assert.match(html, /id="set-sidebar-avatar-size"/);
  assert.match(html, /data-avatar-size-option="small"[^>]*>小<\/button>/);
  assert.match(html, /data-avatar-size-option="medium"[^>]*>中<\/button>/);
  assert.match(html, /data-avatar-size-option="large"[^>]*>大<\/button>/);

  // Verify separated Settings sidebar tabs (常规 / 模型接入 / 应用连接 / 插件与组件 / 消息与设备 / 数据与同步)
  for (const tabId of ['general', 'model', 'apps', 'plugins', 'channels', 'data']) {
    assert.match(html, new RegExp(`id="set-tab-${tabId}"[^>]*data-settings-tab="${tabId}"`), `Settings tab ${tabId} exists`);
  }
  assert.match(dialogsJs, /plugins:tr\('插件与组件',"Plugins & components"\)/);
  assert.match(dialogsJs, /channels:tr\('消息与设备',"Channels & devices"\)/);
  assert.match(dialogsJs, /function syncAppsCategory\(/);
});

