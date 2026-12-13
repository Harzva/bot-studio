'use strict';

// Identity and formatting helpers for Antigravity Desktop Bot bridged via antigravity-botd.
const ANTIGRAVITY_BOT_ID = 'antigravity-desktop';
const ANTIGRAVITY_MCP_HARNESS = 'antigravity-mcp';

function isAntigravityMcpBot(bot) {
  if (!bot || typeof bot !== 'object') return false;
  if (bot.executionLocation === 'node' || bot.executionLocation === 'remote') return false;
  if (bot.antigravityMcp && bot.antigravityMcp.enabled === true) return true;
  if (bot.harness === ANTIGRAVITY_MCP_HARNESS) return true;
  return bot.id === ANTIGRAVITY_BOT_ID;
}

function createDefaultAntigravityBot({
  id = ANTIGRAVITY_BOT_ID,
  name = 'Antigravity',
  title = 'Desktop IDE · AntigravityBot',
  endpoint = '',
  projectId = '',
} = {}) {
  return {
    id,
    name,
    title,
    avatar: 'pal-cobalt',
    color: '#3b6ef5',
    persona: `你是${name}，运行在本机 Antigravity 桌面端上的本地 IDE 智能体。通过 antigravity-botd 局部回环桥接协同工作，遵循单控租约、只读状态探测、批量审批与软取消安全边界。`,
    executionLocation: 'local',
    providerId: '',
    harness: ANTIGRAVITY_MCP_HARNESS,
    model: 'auto',
    toolsEnabled: false,
    antigravityMcp: {
      enabled: true,
      transport: 'loopback-http',
      ...(endpoint ? { endpoint } : {}),
      ...(projectId ? { projectId } : {}),
    },
    messages: [],
    files: [],
    skills: [],
  };
}

function formatAntigravityProgressLine(event) {
  if (!event || typeof event !== 'object') return '';
  const type = String(event.eventType || event.event_type || event.status || event.phase || '').trim();
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : event;
  switch (type) {
    case 'connecting':
      return '[Antigravity] 正在连接本机 antigravity-botd…';
    case 'starting':
      return '[Antigravity] 已交办给 Antigravity 桌面会话，正在启动…';
    case 'STEER_ACCEPTED':
    case 'STEER_DISPATCHED':
      return payload.conversationId
        ? `[Antigravity] 已在会话 ${String(payload.conversationId).slice(0, 8)} 投递指令并持有单控租约。`
        : '[Antigravity] 已向桌面会话投递指令。';
    case 'SESSION_PROGRESS':
    case 'ASSISTANT_DELTA': {
      const text = String(payload.text || payload.delta || payload.progress || '').trim();
      return text ? `[Antigravity] ${text}` : '[Antigravity] 桌面会话正在生成响应…';
    }
    case 'TOOL_ACTIVITY': {
      const toolName = payload.toolName || payload.tool || '工具';
      return `[Antigravity · 工具] 正在调用 ${toolName}…`;
    }
    case 'WAITING_HUMAN_APPROVAL': {
      const toolName = payload.toolName || '敏感步骤';
      return `[等待桌面审批] ${toolName} 需要你在 Antigravity 桌面端确认（或发送软取消指令）。`;
    }
    case 'LEASE_REVOKED_BY_HUMAN':
      return '[租约已移交人类] 检测到你在 Antigravity 桌面端直接介入，Bot Studio 已立即停止自动引导。';
    case 'SOFT_CANCEL_REQUESTED':
      return '[Antigravity] 已请求软取消，将在下一个工具边界生效。';
    case 'SOFT_CANCEL_APPLIED':
      return '[Antigravity] 已在工具边界执行软取消。';
    case 'RECURSION_BLOCKED':
      return '[安全拦截] 已阻止从 Antigravity 反向递归回派 Bot Studio。';
    case 'SESSION_IDLE':
      return '[Antigravity] 桌面会话本轮执行已回到空闲状态。';
    default: {
      const detail = String(payload.progress || payload.message || '').trim();
      return detail ? `[Antigravity] ${detail}` : '';
    }
  }
}

function formatAntigravityFinalReply(result) {
  if (!result || typeof result !== 'object') return 'Antigravity 桌面会话已完成处理。';
  const text = String(result.text || result.answer || result.summary || '').trim();
  if (text) return text;
  if (result.softCancelled || result.status === 'cancelled') {
    return '已在工具边界对 Antigravity 会话执行软取消。';
  }
  if (result.leaseRevoked || result.status === 'lease_revoked') {
    return '检测到人工已接管 Antigravity 桌面会话，Bot Studio 已自动释放控制租约。';
  }
  if (result.conversationId) {
    return `Antigravity 会话 ${result.conversationId} 已完成本轮操作。`;
  }
  return 'Antigravity 桌面会话已完成处理。';
}

module.exports = {
  ANTIGRAVITY_BOT_ID,
  ANTIGRAVITY_MCP_HARNESS,
  isAntigravityMcpBot,
  createDefaultAntigravityBot,
  formatAntigravityProgressLine,
  formatAntigravityFinalReply,
};
