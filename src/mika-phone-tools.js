'use strict';

// Native Bot Studio Tool wrapper for Mika / WeMika: treats Mika purely as a
// phone execution tool callable by ANY local Bot in Bot Studio, with built-in
// closed-loop completion feedback back into Bot Studio.
const crypto = require('node:crypto');

const MIKA_PHONE_TOOL_NAMES = Object.freeze(['mika_phone_run', 'mika_phone_manage']);
const NON_TERMINAL_PROMPT_STATUSES = new Set(['waiting_for_answer', 'waiting_on_phone']);

function mikaFeedbackContentFingerprint(feedback) {
  if (!feedback || typeof feedback !== 'object') return '';
  const status = String(feedback.status || '').trim();
  if (!NON_TERMINAL_PROMPT_STATUSES.has(status)) return '';
  const parts = [
    String(feedback.question || '').trim(),
    Array.isArray(feedback.options) ? feedback.options.map(v => String(v || '').trim()).join('\u001f') : '',
    String(feedback.waitingFor || feedback.waiting_for || '').trim(),
    String(feedback.app || '').trim(),
    String(feedback.reason || '').trim(),
    String(feedback.message || '').trim(),
  ];
  return crypto.createHash('sha256').update(parts.join('\u001e')).digest('hex').slice(0, 12);
}

function mikaFeedbackDedupeKey(feedback) {
  const taskId = String(feedback?.taskId || feedback?.task_id || '').trim();
  const status = String(feedback?.status || '').trim();
  const fp = mikaFeedbackContentFingerprint(feedback);
  return fp ? `${taskId}:${status}:${fp}` : `${taskId}:${status}`;
}

function buildMikaFeedbackMessageId(feedback) {
  const safeTask = String(feedback?.taskId || feedback?.task_id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  const safeStatus = String(feedback?.status || 'done').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  const fp = mikaFeedbackContentFingerprint(feedback);
  return fp ? `msg_mika_fb_${safeTask}_${safeStatus}_${fp}` : `msg_mika_fb_${safeTask}_${safeStatus}`;
}

function fail(code, message) {
  throw Object.assign(new Error(message || code), { code });
}

function validateRunArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('MIKA_TOOL_INVALID_ARGS', '参数必须是对象。');
  if (typeof args.goal !== 'string' || !args.goal.trim() || args.goal.length > 8000) {
    fail('MIKA_TOOL_INVALID_ARGS', 'goal 必须是 1-8000 字符的任务目标。');
  }
  if (args.wait !== undefined && typeof args.wait !== 'boolean') {
    fail('MIKA_TOOL_INVALID_ARGS', 'wait 必须是布尔值。');
  }
  if (args.waitSeconds !== undefined && (!Number.isInteger(args.waitSeconds) || args.waitSeconds < 5 || args.waitSeconds > 600)) {
    fail('MIKA_TOOL_INVALID_ARGS', 'waitSeconds 必须是 5-600 的整数秒。');
  }
  if (args.newConversation !== undefined && typeof args.newConversation !== 'boolean') {
    fail('MIKA_TOOL_INVALID_ARGS', 'newConversation 必须是布尔值。');
  }
  if (args.botId !== undefined && (typeof args.botId !== 'string' || !args.botId.trim() || args.botId.length > 80)) {
    fail('MIKA_TOOL_INVALID_ARGS', 'botId 格式无效。');
  }
}

const MANAGE_ACTIONS = new Set([
  'status', 'task_status', 'answer', 'steer', 'cancel', 'list_tasks',
  'feedback', 'wemika_crm', 'wemika_moments', 'wemika_events',
]);

function validateManageArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('MIKA_TOOL_INVALID_ARGS', '参数必须是对象。');
  if (typeof args.action !== 'string' || !MANAGE_ACTIONS.has(args.action)) {
    fail('MIKA_TOOL_INVALID_ARGS', '无效的 action。');
  }
  if (['answer', 'steer'].includes(args.action) && (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 4000)) {
    fail('MIKA_TOOL_INVALID_ARGS', `${args.action} 需要 1-4000 字符的 text。`);
  }
  if (args.taskId !== undefined && (typeof args.taskId !== 'string' || !args.taskId.trim() || args.taskId.length > 160)) {
    fail('MIKA_TOOL_INVALID_ARGS', 'taskId 格式无效。');
  }
}

function createMikaPhoneTools() {
  return [
    {
      name: 'mika_phone_run',
      title: '通过手机端米卡执行手机任务',
      risk: 'confirm',
      desc: '把手机操作任务交给 Android 手机上的 Mika / WeMika 执行（Mika 作为手机执行工具自主操作手机 App 与网页；付款、验证码与敏感确认强制留在手机端）。默认 wait=true 直接等待结果返回；耗时较长的任务可设 wait=false 后台执行，Mika 完成后会自动把执行结果反馈回 Bot Studio 对话形成闭环。',
      params: {
        type: 'object',
        properties: {
          goal: { type: 'string', minLength: 1, maxLength: 8000, description: '用自然语言描述要在手机上完成的目标。' },
          wait: { type: 'boolean', description: 'true（默认）等待手机完成并直接返回结果；false 立即返回 taskId，完成后自动反馈消息回 Bot Studio。' },
          waitSeconds: { type: 'integer', minimum: 5, maximum: 600, description: 'wait=true 时的最长同步等待秒数，默认 180；超时会自动转为后台跟踪并在完成后反馈回 Bot Studio。' },
          newConversation: { type: 'boolean', description: '是否开启手机端新对话（默认延续上次上下文）。' },
          botId: { type: 'string', minLength: 1, maxLength: 80, description: '可选，指定绑定的 Mika 配置 ID，默认 mika-phone。' },
        },
        required: ['goal'],
        additionalProperties: false,
      },
      run: (args, deps, context) => {
        validateRunArgs(args);
        if (typeof deps.mikaPhoneInvoke !== 'function') fail('MIKA_UNAVAILABLE', '当前未连接手机端 Mika / WeMika。');
        return deps.mikaPhoneInvoke('run', args, context);
      },
    },
    {
      name: 'mika_phone_manage',
      title: '查询与管理手机端米卡任务',
      risk: 'safe',
      desc: '管理手机端 Mika / WeMika 任务与回执：status 探测手机连接、task_status 查任务、answer 回复手机追问、steer 追加要求、cancel 取消任务、list_tasks 列近期任务、feedback 查看自动回传的完成反馈、wemika_crm/wemika_moments/wemika_events 查询 WeMika 微信 CRM/朋友圈/实时事件。',
      params: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...MANAGE_ACTIONS],
            description: '管理动作类型。',
          },
          taskId: { type: 'string', minLength: 1, maxLength: 160, description: '目标手机任务 ID（task_status / answer / steer / cancel 可选或必填）。' },
          text: { type: 'string', minLength: 1, maxLength: 4000, description: 'answer 的回复或 steer 的补充指令。' },
          query: { type: 'string', minLength: 1, maxLength: 120, description: 'wemika_crm 的联系人筛选词或 wemika_moments 的联系人名。' },
          sinceSeq: { type: 'integer', minimum: 0, description: 'wemika_events 的起始序号。' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数上限。' },
          botId: { type: 'string', minLength: 1, maxLength: 80, description: '可选 Mika 配置 ID，默认 mika-phone。' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      run: (args, deps, context) => {
        validateManageArgs(args);
        if (typeof deps.mikaPhoneInvoke !== 'function') fail('MIKA_UNAVAILABLE', '当前未连接手机端 Mika / WeMika。');
        return deps.mikaPhoneInvoke('manage', args, context);
      },
    },
  ];
}

function formatMikaFeedbackMessage(feedback) {
  if (!feedback || typeof feedback !== 'object') return '';
  const goal = String(feedback.goal || '').trim();
  const goalHeader = goal ? `（任务：${goal.slice(0, 80)}${goal.length > 80 ? '…' : ''}）` : '';
  switch (feedback.status) {
    case 'done': {
      const body = String(feedback.answer || '').trim() || '手机端任务已完成。';
      return `【手机端米卡已完成】${goalHeader}\n\n${body}`;
    }
    case 'failed': {
      const reason = String(feedback.reason || '执行失败').trim();
      return `【手机端米卡执行失败】${goalHeader}\n原因：${reason}`;
    }
    case 'cancelled':
      return `【手机端米卡已取消】${goalHeader}`;
    case 'waiting_for_answer': {
      const opts = Array.isArray(feedback.options) && feedback.options.length
        ? `\n可选回答：${feedback.options.join(' / ')}`
        : '';
      return `【手机端米卡追问】${goalHeader}\n${feedback.question || '需要你的补充说明，请直接回复。'}${opts}`;
    }
    case 'waiting_on_phone': {
      const detail = feedback.message || feedback.reason || (feedback.app ? `应用：${feedback.app}` : '') || (feedback.waitingFor ? `等待：${feedback.waitingFor}` : '');
      return `【请到手机上确认】${goalHeader}\n${detail ? `${detail} — ` : ''}此步骤涉及付款、登录或敏感操作，请直接在手机上处理，完成后会自动把结果回传到 Bot Studio。`;
    }
    default:
      return `【手机端米卡状态更新：${feedback.status || 'unknown'}】${goalHeader}`;
  }
}

module.exports = {
  MIKA_PHONE_TOOL_NAMES,
  createMikaPhoneTools,
  validateRunArgs,
  validateManageArgs,
  formatMikaFeedbackMessage,
  mikaFeedbackContentFingerprint,
  mikaFeedbackDedupeKey,
  buildMikaFeedbackMessageId,
};
