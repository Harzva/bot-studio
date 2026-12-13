'use strict';

// Identity & formatting helpers for Mika / WeMika Phone Bots bridged via MCP.
const MIKA_PHONE_BOT_ID = 'mika-phone';
const MIKA_MCP_HARNESS = 'mika-mcp';

function isMikaMcpBot(bot) {
  if (!bot || typeof bot !== 'object') return false;
  if (bot.executionLocation === 'node' || bot.executionLocation === 'remote') return false;
  if (bot.mikaMcp && bot.mikaMcp.enabled === true) return true;
  if (bot.harness === MIKA_MCP_HARNESS) return true;
  return bot.id === MIKA_PHONE_BOT_ID;
}

function createDefaultMikaBot({
  id = MIKA_PHONE_BOT_ID,
  name = '米卡',
  transport = 'usb',
  modelLabel = '',
  packageName = '',
} = {}) {
  const subtitle = modelLabel
    ? `经由 ${packageName === 'com.botstudio.wemika' ? 'WeMika' : 'Mika'} MCP 控制手机（${modelLabel}）`
    : '经由 Mika / WeMika MCP 控制手机，替你操作手机 App 与网页，敏感确认留在手机端。';
  return {
    id,
    name,
    title: 'Phone Agent · Mika',
    avatar: 'pal-sprout',
    color: '#51745c',
    persona: `你是${name}，运行在 Android 手机上的 Mika / WeMika 手机执行助手。${subtitle}`,
    executionLocation: 'local',
    providerId: '',
    harness: 'dsh',
    model: 'auto',
    toolsEnabled: false,
    mikaMcp: {
      enabled: true,
      transport,
      ...(packageName ? { packageName } : {}),
    },
    messages: [],
    files: [],
    skills: [],
  };
}

function formatMikaProgressLine(event) {
  if (!event || typeof event !== 'object') return '';
  const status = String(event.status || event.phase || '');
  switch (status) {
    case 'connecting':
      return '[手机] 正在连接 Mika / WeMika…';
    case 'starting':
      return '[手机] 已把任务交给手机端米卡，正在启动…';
    case 'queued':
      return event.progress ? `[手机排队中] ${event.progress}` : '[手机排队中] 等待前序手机任务完成…';
    case 'running': {
      const step = Number.isInteger(event.step) && event.step > 0 ? `第 ${event.step} 步` : '执行中';
      return event.progress ? `[手机 · ${step}] ${event.progress}` : `[手机 · ${step}] 正在手机上操作…`;
    }
    case 'paused':
      return event.progress ? `[手机已暂停] ${event.progress}` : '[手机已暂停] 等待手机解锁或条件就绪…';
    case 'waiting_for_answer': {
      const opts = Array.isArray(event.options) && event.options.length
        ? `\n可选回答：${event.options.join(' / ')}`
        : '';
      return `[手机追问] ${event.question || '米卡需要你的补充说明，请直接回复。'}${opts}`;
    }
    case 'waiting_on_phone': {
      const detail = event.message || event.reason || (event.app ? `应用：${event.app}` : '');
      return `[请到手机确认] ${detail ? `${detail} — ` : ''}此步骤涉及付款、登录或敏感操作，请直接在手机上确认，完成后会自动继续。`;
    }
    default:
      return event.progress ? `[手机] ${event.progress}` : '';
  }
}

function formatMikaFinalReply(task) {
  const answer = String(task?.answer || '').trim();
  const parts = [];
  if (answer) parts.push(answer);
  if (Array.isArray(task?.unconfirmed) && task.unconfirmed.length) {
    parts.push(`待你在手机上确认的事项：\n${task.unconfirmed.map(item => `- ${item}`).join('\n')}`);
  }
  if (Array.isArray(task?.files) && task.files.length) {
    parts.push(`手机侧附件：\n${task.files.map(f => `- ${f.name} (${f.size} B)`).join('\n')}`);
  }
  return parts.join('\n\n') || '手机端米卡已完成任务。';
}

module.exports = {
  MIKA_PHONE_BOT_ID,
  MIKA_MCP_HARNESS,
  isMikaMcpBot,
  createDefaultMikaBot,
  formatMikaProgressLine,
  formatMikaFinalReply,
};
