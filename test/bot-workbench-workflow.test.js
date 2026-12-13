'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TERMINAL_STATES,
  WORKFLOW_SUMMARY_VERSION,
  WORKFLOW_SUMMARY_LIMITS,
  createBotWorkbenchSummary
} = require('../src/bot-workbench-workflow');

function input(overrides = {}) {
  return {
    schemaVersion: 1,
    bot: { id: 'bot-alpha', name: 'Alpha **Bot**' },
    workItems: [
      {
        botId: 'bot-alpha',
        taskId: 'task-03',
        title: 'Cancelled title',
        taskName: '整理资料',
        terminalState: 'cancelled'
      },
      {
        botId: 'bot-alpha',
        taskId: 'task-02',
        title: 'Interrupted title',
        taskName: '等待确认',
        terminalState: 'interrupted'
      },
      {
        botId: 'bot-alpha',
        taskId: 'task-01',
        title: 'Completed title',
        taskName: '读取数据',
        terminalState: 'completed'
      },
      {
        botId: 'bot-alpha',
        taskId: 'task-04',
        title: 'Failed title',
        taskName: '保存结果',
        terminalState: 'failed'
      }
    ],
    ...overrides
  };
}

test('version 1 returns a fixed projection and the same bytes for repeated input', () => {
  const source = input();
  const first = createBotWorkbenchSummary(source);
  const second = createBotWorkbenchSummary(structuredClone(source));

  assert.equal(WORKFLOW_SUMMARY_VERSION, 1);
  assert.deepEqual(TERMINAL_STATES, ['completed', 'failed', 'cancelled', 'interrupted']);
  assert.deepEqual(first, {
    summaryVersion: 1,
    bot: { id: 'bot-alpha', name: 'Alpha **Bot**' },
    workItems: [
      {
        botId: 'bot-alpha',
        taskId: 'task-01',
        title: 'Completed title',
        taskName: '读取数据',
        terminalState: 'completed',
        stateLabel: '已完成'
      },
      {
        botId: 'bot-alpha',
        taskId: 'task-04',
        title: 'Failed title',
        taskName: '保存结果',
        terminalState: 'failed',
        stateLabel: '失败'
      },
      {
        botId: 'bot-alpha',
        taskId: 'task-03',
        title: 'Cancelled title',
        taskName: '整理资料',
        terminalState: 'cancelled',
        stateLabel: '已取消'
      },
      {
        botId: 'bot-alpha',
        taskId: 'task-02',
        title: 'Interrupted title',
        taskName: '等待确认',
        terminalState: 'interrupted',
        stateLabel: '已中断'
      }
    ],
    markdown: [
      '### Bot 工作摘要',
      '',
      '**Bot**: Alpha \\*\\*Bot\\*\\*',
      '',
      '| 任务 | 标题 | 终态 |',
      '| --- | --- | --- |',
      '| 读取数据 | Completed title | completed（已完成） |',
      '| 保存结果 | Failed title | failed（失败） |',
      '| 整理资料 | Cancelled title | cancelled（已取消） |',
      '| 等待确认 | Interrupted title | interrupted（已中断） |'
    ].join('\n')
  });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(source, input());
});

test('user text is escaped for Markdown and malformed text is rejected', () => {
  const unsafe = input();
  unsafe.workItems[0] = {
    botId: 'bot-alpha',
    taskId: 'unsafe-1',
    title: '![图](example) **bold** <script>',
    taskName: '普通文字',
    terminalState: 'completed'
  };
  const summary = createBotWorkbenchSummary(unsafe);
  assert(summary.markdown.includes('\\!\\[图\\]\\(example\\) \\*\\*bold\\*\\* \\<script\\>'));
  assert(!summary.markdown.includes('![图](example)'));

  for (const character of ['\n', '\r', '\t', '\u202e', '\u0000']) {
    const bad = input();
    bad.workItems[0].title = `owned${character}text`;
    assert.throws(() => createBotWorkbenchSummary(bad), /WORKFLOW_SUMMARY_INVALID_WORK_ITEM/);
  }
});

test('cross-BOT affiliation and unknown terminal states are rejected', () => {
  const otherBot = input();
  otherBot.workItems[0].botId = 'bot-other';
  assert.throws(() => createBotWorkbenchSummary(otherBot), error => {
    assert.equal(error.code, 'WORKFLOW_SUMMARY_BOT_MISMATCH');
    return true;
  });

  const unknownState = input();
  unknownState.workItems[0].terminalState = 'running';
  assert.throws(() => createBotWorkbenchSummary(unknownState), error => {
    assert.equal(error.code, 'WORKFLOW_SUMMARY_INVALID_WORK_ITEM');
    return true;
  });

  const duplicate = input();
  duplicate.workItems[1].taskId = duplicate.workItems[0].taskId;
  assert.throws(() => createBotWorkbenchSummary(duplicate), /WORKFLOW_SUMMARY_DUPLICATE_TASK_ID/);
});

test('count and field bounds are enforced without accepting extra schema fields', () => {
  const tooManyItems = input({
    workItems: Array.from({ length: WORKFLOW_SUMMARY_LIMITS.maxWorkItems + 1 }, (_, index) => ({
      botId: 'bot-alpha',
      taskId: `task-${index}`,
      title: 'bounded',
      taskName: 'bounded',
      terminalState: 'completed'
    }))
  });
  assert.throws(() => createBotWorkbenchSummary(tooManyItems), /WORKFLOW_SUMMARY_WORK_ITEMS_TOO_LARGE/);

  const cases = [
    ['bot.id', 'bot.name', 'WORKFLOW_SUMMARY_INVALID_BOT'],
    ['bot.name', 'bot.name', 'WORKFLOW_SUMMARY_INVALID_BOT'],
    ['task.id', 'task.id', 'WORKFLOW_SUMMARY_INVALID_WORK_ITEM'],
    ['task.title', 'task.title', 'WORKFLOW_SUMMARY_INVALID_WORK_ITEM'],
    ['task.taskName', 'task.taskName', 'WORKFLOW_SUMMARY_INVALID_WORK_ITEM']
  ];
  for (const [, , expectedCode] of cases) {
    const empty = input();
    if (expectedCode === 'WORKFLOW_SUMMARY_INVALID_BOT') {
      empty.bot.id = '';
      empty.bot.name = '';
    } else {
      empty.workItems[0].taskId = '';
      empty.workItems[0].title = '';
      empty.workItems[0].taskName = '';
    }
    assert.throws(() => createBotWorkbenchSummary(empty), new RegExp(expectedCode));
  }

  const oversized = input();
  oversized.bot.name = 'a'.repeat(WORKFLOW_SUMMARY_LIMITS.maxBotNameBytes + 1);
  assert.throws(() => createBotWorkbenchSummary(oversized), /WORKFLOW_SUMMARY_INVALID_BOT/);

  for (const [field, limit, code] of [
    ['taskId', WORKFLOW_SUMMARY_LIMITS.maxTaskIdBytes, 'WORKFLOW_SUMMARY_INVALID_WORK_ITEM'],
    ['title', WORKFLOW_SUMMARY_LIMITS.maxTitleBytes, 'WORKFLOW_SUMMARY_INVALID_WORK_ITEM'],
    ['taskName', WORKFLOW_SUMMARY_LIMITS.maxTaskNameBytes, 'WORKFLOW_SUMMARY_INVALID_WORK_ITEM']
  ]) {
    const candidate = input();
    candidate.workItems[0][field] = 'a'.repeat(limit + 1);
    assert.throws(() => createBotWorkbenchSummary(candidate), new RegExp(code));
    candidate.workItems[0][field] = 'a'.repeat(limit);
    assert.doesNotThrow(() => createBotWorkbenchSummary(candidate));
  }

  const botId = input();
  botId.bot.id = 'a'.repeat(WORKFLOW_SUMMARY_LIMITS.maxBotIdBytes + 1);
  assert.throws(() => createBotWorkbenchSummary(botId), /WORKFLOW_SUMMARY_INVALID_BOT/);

  const unsupported = input({ schemaVersion: 2 });
  assert.throws(() => createBotWorkbenchSummary(unsupported), /WORKFLOW_SUMMARY_UNSUPPORTED_VERSION/);

  const extraField = input({ hostCommand: 'must not be accepted' });
  assert.throws(() => createBotWorkbenchSummary(extraField), /WORKFLOW_SUMMARY_INVALID_INPUT/);

  const maxCount = input({
    workItems: Array.from({ length: WORKFLOW_SUMMARY_LIMITS.maxWorkItems }, (_, index) => ({
      botId: 'bot-alpha',
      taskId: `task-${String(index).padStart(2, '0')}`,
      title: `title-${index}`,
      taskName: `name-${index}`,
      terminalState: 'completed'
    }))
  });
  assert.equal(createBotWorkbenchSummary(maxCount).workItems.length, WORKFLOW_SUMMARY_LIMITS.maxWorkItems);
});

test('empty work has a deterministic no-entry projection', () => {
  const empty = input({ workItems: [] });
  const summary = createBotWorkbenchSummary(empty);
  assert.deepEqual(summary.workItems, []);
  assert.equal(summary.markdown, [
    '### Bot 工作摘要',
    '',
    '**Bot**: Alpha \\*\\*Bot\\*\\*',
    '',
    '_没有终态工作条目。_'
  ].join('\n'));
});

test('task board adapter projects only one Bot’s confirmed terminal rows and no raw history', () => {
  const { summarizeBotTaskBoard } = require('../src/bot-workbench-workflow');
  const bot = { id: 'test-bot', name: '工作' };
  const list = botId => {
    assert.equal(botId, bot.id);
    return [
      { id: 'waiting', botId, status: 'queued', title: 'queued private' },
      { id: 'unknown', botId, status: 'done', resultPending: true, title: 'unknown private' },
      { id: 'original', botId, status: 'done', title: '测试\x01标题', agentName: 'Fixture', instruction: 'private instructions' },
    ];
  };
  const first = summarizeBotTaskBoard(bot, { list });
  assert.equal(first.workItems.length, 1);
  assert.match(first.markdown, /测试 标题/);
  assert.doesNotMatch(JSON.stringify(first), /private|original/);
  assert.deepEqual(summarizeBotTaskBoard(bot, { list }), first);
  assert.throws(() => summarizeBotTaskBoard(bot, { list: () => [{ botId: 'other', id: '1' }] }), /BOT_MISMATCH/);
});
