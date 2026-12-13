'use strict';

// Version 1 is a narrow projection for one host-selected BOT. It accepts only
// already-selected synthetic terminal work rows, validates their affiliation
// and bounds, and renders a deterministic local summary. This module performs
// no shell, network, filesystem, model, timer or scheduling operations.

const WORKFLOW_SUMMARY_VERSION = 1;
const TERMINAL_STATES = Object.freeze(['completed', 'failed', 'cancelled', 'interrupted']);
const TERMINAL_STATE_LABELS = Object.freeze({
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断'
});
const WORKFLOW_SUMMARY_LIMITS = Object.freeze({
  maxWorkItems: 20,
  maxBotIdBytes: 80,
  maxBotNameBytes: 120,
  maxTaskIdBytes: 64,
  maxTitleBytes: 160,
  maxTaskNameBytes: 240
});

const INPUT_KEYS = Object.freeze(['schemaVersion', 'bot', 'workItems']);
const BOT_KEYS = Object.freeze(['id', 'name']);
const WORK_ITEM_KEYS = Object.freeze(['botId', 'taskId', 'title', 'taskName', 'terminalState']);
const STATE_ORDER = Object.freeze({
  completed: 0,
  failed: 1,
  cancelled: 2,
  interrupted: 3
});

// Reject controls, bidirectional/format spoofing and line separators before
// Markdown rendering. Text is otherwise preserved as literal data.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ASCII_MARKDOWN_PUNCTUATION = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');

function invalid(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactRecord(value, keys) {
  if (!record(value) || Object.keys(value).length !== keys.length) return false;
  return keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function isWellFormedText(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function boundedText(value, maxBytes) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxBytes || !isWellFormedText(value)) return null;
  if (Buffer.byteLength(value, 'utf8') > maxBytes || UNSAFE_TEXT.test(value)) return null;
  return value;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function escapeMarkdownText(value) {
  let result = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    result += codePoint < 0x80 && ASCII_MARKDOWN_PUNCTUATION.has(character)
      ? '\\' + character
      : character;
  }
  return result;
}

function normalizeWorkItem(value, botId) {
  if (!exactRecord(value, WORK_ITEM_KEYS)) throw invalid('WORKFLOW_SUMMARY_INVALID_WORK_ITEM');

  if (value.botId !== botId) throw invalid('WORKFLOW_SUMMARY_BOT_MISMATCH');
  const taskId = boundedText(value.taskId, WORKFLOW_SUMMARY_LIMITS.maxTaskIdBytes);
  const title = boundedText(value.title, WORKFLOW_SUMMARY_LIMITS.maxTitleBytes);
  const taskName = boundedText(value.taskName, WORKFLOW_SUMMARY_LIMITS.maxTaskNameBytes);
  const terminalState = value.terminalState;
  if (!taskId || !title || !taskName || typeof terminalState !== 'string' || !Object.hasOwn(TERMINAL_STATE_LABELS, terminalState)) {
    throw invalid('WORKFLOW_SUMMARY_INVALID_WORK_ITEM');
  }

  return {
    botId,
    taskId,
    title,
    taskName,
    terminalState,
    stateLabel: TERMINAL_STATE_LABELS[terminalState]
  };
}

function compareWorkItems(left, right) {
  return (STATE_ORDER[left.terminalState] - STATE_ORDER[right.terminalState]) ||
    compareText(left.taskName, right.taskName) ||
    compareText(left.title, right.title) ||
    compareText(left.taskId, right.taskId);
}

function renderMarkdown(bot, workItems) {
  const lines = [
    '### Bot 工作摘要',
    '',
    `**Bot**: ${escapeMarkdownText(bot.name)}`,
    ''
  ];

  if (workItems.length === 0) {
    lines.push('_没有终态工作条目。_');
    return lines.join('\n');
  }

  lines.push('| 任务 | 标题 | 终态 |');
  lines.push('| --- | --- | --- |');
  for (const item of workItems) {
    lines.push(`| ${escapeMarkdownText(item.taskName)} | ${escapeMarkdownText(item.title)} | ${item.terminalState}（${item.stateLabel}） |`);
  }
  return lines.join('\n');
}

function createBotWorkbenchSummary(input) {
  if (!exactRecord(input, INPUT_KEYS)) throw invalid('WORKFLOW_SUMMARY_INVALID_INPUT');
  if (input.schemaVersion !== WORKFLOW_SUMMARY_VERSION) {
    throw invalid('WORKFLOW_SUMMARY_UNSUPPORTED_VERSION');
  }
  if (!exactRecord(input.bot, BOT_KEYS)) throw invalid('WORKFLOW_SUMMARY_INVALID_BOT');

  const botId = boundedText(input.bot.id, WORKFLOW_SUMMARY_LIMITS.maxBotIdBytes);
  const botName = boundedText(input.bot.name, WORKFLOW_SUMMARY_LIMITS.maxBotNameBytes);
  if (!botId || !botName) throw invalid('WORKFLOW_SUMMARY_INVALID_BOT');
  if (!Array.isArray(input.workItems) || input.workItems.length > WORKFLOW_SUMMARY_LIMITS.maxWorkItems) {
    throw invalid('WORKFLOW_SUMMARY_WORK_ITEMS_TOO_LARGE');
  }

  const workItems = input.workItems.map(item => normalizeWorkItem(item, botId));
  const seenTaskIds = new Set();
  for (const item of workItems) {
    if (seenTaskIds.has(item.taskId)) throw invalid('WORKFLOW_SUMMARY_DUPLICATE_TASK_ID');
    seenTaskIds.add(item.taskId);
  }
  workItems.sort(compareWorkItems);

  return {
    summaryVersion: WORKFLOW_SUMMARY_VERSION,
    bot: { id: botId, name: botName },
    workItems,
    markdown: renderMarkdown({ name: botName }, workItems)
  };
}

// Construct from the existing host-owned task board, never from renderer rows.
function summarizeBotTaskBoard(bot, taskBoard) {
  const stateMap = new Map([['done', 'completed'], ['failed', 'failed'], ['canceled', 'cancelled'], ['interrupted', 'interrupted']]);
  const { validBotId } = require('./persistence');
  if (!validBotId(bot?.id) || typeof taskBoard?.list !== 'function') throw invalid('WORKFLOW_SUMMARY_INVALID_BOT');
  function label(value, limit, fallback) {
    if (typeof value !== 'string') return fallback;
    let text = '', bytes = 0;
    for (const char of value.slice(0, limit * 2)) {
      const clean = UNSAFE_TEXT.test(char) || !isWellFormedText(char) ? ' ' : char;
      const size = Buffer.byteLength(clean);
      if (bytes + size > limit) break;
      text += clean;
      bytes += size;
    }
    return text.trim() || fallback;
  }
  const workItems = [];
  for (const task of taskBoard.list(bot.id)) {
    if (task?.botId !== bot.id) throw invalid('WORKFLOW_SUMMARY_BOT_MISMATCH');
    if (!stateMap.has(task.status) || task.resultPending === true || task.completionStatus === 'unknown') continue;
    if (workItems.length === WORKFLOW_SUMMARY_LIMITS.maxWorkItems) break;
    if (typeof task.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(task.id)) {
      throw invalid('WORKFLOW_SUMMARY_INVALID_WORK_ITEM');
    }
    const taskId = require('node:crypto').createHash('sha256').update(task.id).digest('hex');
    workItems.push({
      botId: bot.id, taskId,
      title: label(task.title, WORKFLOW_SUMMARY_LIMITS.maxTitleBytes, '未命名任务'),
      taskName: label(task.agentName, WORKFLOW_SUMMARY_LIMITS.maxTaskNameBytes, 'Bot 工作'),
      terminalState: stateMap.get(task.status),
    });
  }
  return createBotWorkbenchSummary({
    schemaVersion: WORKFLOW_SUMMARY_VERSION,
    bot: { id: bot.id, name: label(bot.name, WORKFLOW_SUMMARY_LIMITS.maxBotNameBytes, 'Bot') },
    workItems,
  });
}

module.exports = {
  TERMINAL_STATES,
  WORKFLOW_SUMMARY_VERSION,
  WORKFLOW_SUMMARY_LIMITS,
  createBotWorkbenchSummary,
  summarizeBotTaskBoard,
};
