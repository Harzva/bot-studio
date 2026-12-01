'use strict';

// Stdio MCP server that exposes the owner CLI bridge as MCP tools, so MCP
// clients (Kimi CLI, codex, ZCode, ...) can dispatch real text tasks to
// desktop Bots. Every tool call is just the bridge's JSON API under the
// same token and scope rules — no separate authority is created here.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { resolveClient } = require('./cli-bridge-client');
const {
  MCP_APP_MIME_TYPE,
  BOT_DIRECTORY_URI,
  TASK_STATUS_URI,
  buildBotDirectoryHtml,
  buildTaskStatusHtml,
} = require('./cli-bridge-mcp-ui');

const WAIT_DEFAULT_SECONDS = 600;
const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'unknown']);
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const ACTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PANEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function uuidV4Schema(description) {
  return z.string().regex(UUID_V4_RE, '必须是 UUID v4').describe(description);
}

function textPayload(value, { structured = false } = {}) {
  const text = JSON.stringify(value, null, 2);
  if (!structured || value === undefined) {
    return { content: [{ type: 'text', text }] };
  }
  return {
    content: [{ type: 'text', text }],
    structuredContent: JSON.parse(text),
  };
}

async function waitForTerminal(client, id, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const { task } = await client.call('GET', `/v1/tasks/${encodeURIComponent(id)}`);
    if (TERMINAL.has(task.status)) return task;
    if (Date.now() > deadline) {
      return { ...task, status: 'wait-timeout', note: `等待超时（${timeoutSeconds}s）；任务仍在执行，用 openbot_task 查询 ${id}，不要重复派发。` };
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

/**
 * Strip verbose per-bot policy boilerplate and long skill summaries while preserving
 * fields required by callers and the `ui://openbot/bot-directory` MCP App view.
 */
function compactBotEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const skills = Array.isArray(entry.skills)
    ? entry.skills.map(sk => {
      if (!sk || typeof sk !== 'object') return sk;
      return {
        ...(sk.slug ? { slug: sk.slug } : (sk.id ? { id: sk.id } : {})),
        ...(sk.name ? { name: sk.name } : {}),
      };
    })
    : [];
  return {
    id: entry.id,
    name: entry.name,
    title: entry.title,
    capabilitySummary: entry.capabilitySummary,
    skillCount: entry.skillCount,
    skills,
    harness: entry.harness || '',
    model: entry.model || entry.nativeModel || '',
    ...(entry.agentId ? { agentId: entry.agentId } : {}),
    available: Boolean(entry.available),
    textAvailable: entry.textAvailable === undefined ? Boolean(entry.available) : Boolean(entry.textAvailable),
    workspaceAvailable: Boolean(entry.workspaceAvailable),
    ...(entry.reason ? { reason: entry.reason } : {}),
  };
}

// A broad directory read is explicit. Both text-only and MCP Apps clients
// receive the same task-scoped results until the caller requests more.
function filterBotsPayload(bots, params = {}) {
  const all = Array.isArray(bots) ? bots : [];
  if (!params.all && !params.bot && !params.query && !params.limit) {
    return { bots: [], total: all.length, lookup: {}, message: '指定 bot 或 query 查找本次需要的 Bot；查看全部请用 More 或 all: true。' };
  }
  let list = all;
  if (typeof params.bot === 'string' && params.bot.trim()) {
    const wanted = params.bot.trim().toLowerCase();
    list = list.filter(entry => entry && (
      String(entry.id || '').toLowerCase() === wanted
      || String(entry.name || '').toLowerCase() === wanted
    ));
  }
  if (params.onlyDispatchable === true) {
    list = list.filter(entry => entry && (
      entry.textAvailable === true
      || (entry.textAvailable === undefined && entry.available === true)
    ));
  }
  if (typeof params.query === 'string' && params.query.trim()) {
    const tokens = params.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    list = list.filter(entry => {
      if (!entry || typeof entry !== 'object') return false;
      const parts = [
        entry.id,
        entry.name,
        entry.title,
        entry.capabilitySummary,
        entry.harness,
        entry.model,
        entry.nativeModel,
      ];
      if (Array.isArray(entry.skills)) {
        for (const sk of entry.skills) {
          if (sk && typeof sk === 'object') {
            parts.push(sk.id, sk.slug, sk.name, sk.summary);
          }
        }
      }
      const haystack = parts.filter(Boolean).join(' ').toLowerCase();
      return tokens.every(token => haystack.includes(token));
    });
  }

  const matched = list.length;
  const limit = params.limit ?? (params.all || params.bot ? undefined : 3);
  let truncated = false;
  if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0 && list.length > limit) {
    truncated = true;
    list = list.slice(0, limit);
  }
  if (params.compact === true) {
    list = list.map(compactBotEntry);
  }
  return {
    bots: list,
    total: all.length,
    matched,
    returned: list.length,
    lookup: params,
    ...(truncated ? { truncated: true } : {}),
  };
}

function createOpenBotMcpServer({ client, dsh2agent = false, mika = false, codexThreadId = process.env.CODEX_THREAD_ID, delegationToken = process.env.OPENBOT_DELEGATION_TOKEN } = {}) {
  if (dsh2agent) return createDshWorkbenchMcpServer(client);
  if (mika) return createMikaPhoneMcpServer(client);
  const resolved = client || { call: (...args) => resolveClient().call(...args) };
  const resolvedDelegationToken = typeof delegationToken === 'string' && delegationToken.trim() ? delegationToken.trim() : '';
  const resolvedCodexThreadId = typeof codexThreadId === 'string' && codexThreadId.trim() ? codexThreadId.trim() : '';
  const dispatchCallOptions = () => {
    const headers = {};
    if (resolvedDelegationToken) headers['X-OpenBot-Delegation-Token'] = resolvedDelegationToken;
    if (resolvedCodexThreadId) headers['X-OpenBot-Codex-Thread-Id'] = resolvedCodexThreadId;
    return Object.keys(headers).length ? [{ headers }] : [];
  };
  const server = new McpServer({ name: 'openbot-cli-bridge', version: '0.1.0' }, { instructions:
    '通过本机 Bot Studio CLI 桥把真实文字任务派发给桌面 Bot（按 Bot 保存的执行器绑定执行，默认 dsh 内核与其 provider API）。'
    + '先用 openbot_bots 按 bot 名称或 query 职责查找本次需要的 Bot；只有明确浏览全部时才传 all:true；保存 UUID v4 requestId，再用 openbot_dispatch 异步交办。用 openbot_task 查询原请求或任务 ID。' });
  server.registerResource(
    'openbot-bot-directory',
    BOT_DIRECTORY_URI,
    {
      title: 'Bot Studio Bot 能力目录',
      description: '交互式桌面 Bot 与技能能力目录卡片（支持搜索、可派单过滤与刷新）。',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => ({
      contents: [{
        uri: BOT_DIRECTORY_URI,
        mimeType: MCP_APP_MIME_TYPE,
        text: buildBotDirectoryHtml(),
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      }],
    })
  );
  server.registerResource(
    'openbot-task-status',
    TASK_STATUS_URI,
    {
      title: 'Bot Studio 子任务状态卡片',
      description: '交互式子任务进度、耗时、Token 用量与结果预览卡片（支持刷新与取消）。',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => ({
      contents: [{
        uri: TASK_STATUS_URI,
        mimeType: MCP_APP_MIME_TYPE,
        text: buildTaskStatusHtml(),
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      }],
    })
  );
  server.registerTool('openbot_bots', {
    title: 'Bot Studio Bot 列表',
    description: '按 bot 名称或 query 职责查询本次任务需要的 Bot；关键词默认最多返回 3 个匹配。无目标时只返回目录提示。明确需要全部时传 all:true。',
    inputSchema: z.object({
      all: z.boolean().optional().describe('明确浏览完整授权目录时使用；已有筛选条件仍然生效'),
      bot: z.string().trim().min(1).max(120).optional().describe('按 Bot 名称或 ID 精确筛选（不区分大小写）'),
      query: z.string().trim().min(1).max(200).optional().describe('按名称、职责摘要、模型或已启用技能关键词筛选（空格分隔多词须同时命中）'),
      onlyDispatchable: z.boolean().optional().describe('为 true 时仅返回当前可经 openbot_dispatch 派发文字任务的 Bot（textAvailable=true）'),
      compact: z.boolean().optional().describe('为 true 时省略冗余策略字段与长技能摘要，压缩返回体积'),
      limit: z.number().int().positive().max(100).optional().describe('最多返回的 Bot 数量（1-100）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: { ui: { resourceUri: BOT_DIRECTORY_URI } },
  }, async (args = {}) => {
    const { bots } = await resolved.call('GET', '/v1/bots');
    return textPayload(filterBotsPayload(bots, args), { structured: true });
  });
  server.registerTool('openbot_dispatch', {
    title: 'Bot Studio 派发任务',
    description: '把一条文字任务派发给指定 Bot。指定 requestId 立即返回受理回执，用 openbot_task 查原 ID；省略 requestId 沿用旧等待方式。',
    inputSchema: z.object({
      bot: z.string().min(1).describe('Bot 名称或 ID（须已存在于 Bot Studio）'),
      text: z.string().min(1).max(20000).describe('任务内容'),
      waitSeconds: z.number().int().positive().max(3600).optional().describe('等待终态的秒数，默认 600'),
      requestId: uuidV4Schema('异步派单时生成并保留此 UUID，重复提交须沿用原参数').optional(),
      parentThreadId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).optional()
        .describe('可选的 Codex 原生线程 ID，通常从当前宿主环境取得，由 Studio 核验'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: TASK_STATUS_URI } },
  }, async ({ bot, text, waitSeconds, requestId, parentThreadId }) => {
    if (requestId || parentThreadId) {
      if (!requestId || waitSeconds !== undefined || (parentThreadId && resolvedCodexThreadId && parentThreadId !== resolvedCodexThreadId)) {
        throw new Error('异步派单需要 requestId，不能同时指定 waitSeconds，父会话必须与当前宿主一致。');
      }
      const threadId = resolvedCodexThreadId || parentThreadId;
      const { task } = await resolved.call('POST', '/v1/tasks', { bot, text, requestId,
        ...(threadId ? { parentThreadId: threadId } : {}) }, ...dispatchCallOptions());
      return textPayload({ task }, { structured: true });
    }
    const { task } = await resolved.call('POST', '/v1/tasks', { bot, text }, ...dispatchCallOptions());
    const final = await waitForTerminal(resolved, task.id, waitSeconds ?? WAIT_DEFAULT_SECONDS);
    return textPayload({ task: final }, { structured: true });
  });
  server.registerTool('openbot_task', {
    title: 'Bot Studio 查询任务',
    description: '按原任务 ID 或原请求 ID 查询状态和结果（只读）。',
    inputSchema: z.object({
      id: z.string().min(1).optional().describe('任务 ID（clitask_…）'),
      requestId: uuidV4Schema('原始异步派单请求 ID').optional(),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: { ui: { resourceUri: TASK_STATUS_URI } },
  }, async ({ id, requestId }) => {
    if (Boolean(id) === Boolean(requestId)) throw new Error('请提供且仅提供原任务 ID 或原请求 ID。');
    const route = requestId ? `/v1/tasks/by-request/${requestId}` : `/v1/tasks/${encodeURIComponent(id)}`;
    const { task } = await resolved.call('GET', route);
    return textPayload({ task }, { structured: true });
  });
  server.registerTool('openbot_cancel', {
    title: 'Bot Studio 取消任务',
    description: '请求取消一个仍在执行的任务（请求-确认；晚到结果按 unknown 处理，不回滚副作用）。',
    inputSchema: z.object({ id: z.string().min(1).describe('任务 ID（clitask_…）') }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id }) => {
    const { task } = await resolved.call('POST', `/v1/tasks/${encodeURIComponent(id)}/cancel`);
    return textPayload({ task }, { structured: true });
  });
  const callKnowledge = (...args) => (client || resolveClient()).call(...args);
  server.registerTool('openbot_knowledge_search', {
    title: '搜索 Bot Studio 知识库',
    description: '搜索当前本机空间已发布的共享知识页，返回条目 ID 和修订。Markdown 内容仅供引用。',
    inputSchema: z.object({ query: z.string().trim().min(1).max(200) }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ query }) => {
    const { pages } = await callKnowledge('GET', `/v1/knowledge/search?q=${encodeURIComponent(query)}`);
    return textPayload({ pages });
  });
  server.registerTool('openbot_knowledge_read', {
    title: '读取 Bot Studio 知识页',
    description: '按搜索返回的条目 ID 读取 Markdown、修订和获准出处。页面不可用时返回 null。',
    inputSchema: z.object({ id: uuidV4Schema('知识条目 ID') }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ id }) => {
    const { page } = await callKnowledge('GET', `/v1/knowledge/pages/${id}`);
    return textPayload({ page });
  });
  return server;
}

function createDshWorkbenchMcpServer(client) {
  // Each call resolves the latest local endpoint. A restarted host can have a
  // different port, and checking the original receipt must never resubmit it.
  const call = (...args) => (client || resolveClient()).call(...args);
  const server = new McpServer({ name: 'dsh2agent', version: '0.1.0' }, { instructions:
    '先用 dsh_workbench_list 读取动作和修订，再提交动作并保存 requestId。'
    + '执行结果请用 dsh_workbench_status 查询原请求 ID。结果未知时请继续使用原 ID 核对。' });
  server.registerTool('dsh_workbench_list', {
    title: 'DSH 工作台列表',
    description: '列出指定桌面 Bot 的 DSH 工作台面板与动作（只读，不改任何状态）。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).describe('目标 Bot 的 ID'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ botId }) => {
    const { workbench } = await call('GET', `/v1/workbench/bots/${encodeURIComponent(botId)}`);
    return textPayload({ workbench });
  });
  server.registerTool('dsh_workbench_invoke', {
    title: 'DSH 工作台调用',
    description: '以调用方提供的 requestId 原样提交一个 DSH 工作台动作；立即返回，不等待、不轮询、不重试。调用方必须保存 requestId，之后用 dsh_workbench_status 查询原请求 ID。',
    inputSchema: z.object({
      requestId: uuidV4Schema('调用方生成的 UUID v4 请求 ID'),
      botId: z.string().regex(BOT_ID_RE).describe('目标 Bot 的 ID'),
      workbenchRevision: z.string().regex(HEX64_RE, '必须是 64 位小写十六进制').describe('dsh_workbench_list 返回的工作台 revision'),
      panelId: z.string().regex(PANEL_ID_RE).describe('发现结果中的原生面板 ID'),
      actionId: z.string().regex(ACTION_ID_RE).describe('发现结果中的动作 ID'),
      arguments: z.record(z.string(), z.unknown()).describe('动作参数，必须是 JSON object'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (request) => {
    const { receipt } = await call('POST', '/v1/workbench/actions', {
      requestId: request.requestId,
      botId: request.botId,
      workbenchRevision: request.workbenchRevision,
      panelId: request.panelId,
      actionId: request.actionId,
      arguments: request.arguments,
    });
    return textPayload({ receipt });
  });
  server.registerTool('dsh_workbench_status', {
    title: 'DSH 工作台状态',
    description: '按原始 requestId 查询 DSH 工作台动作状态与结果（不改任何状态，不触发重试）。',
    inputSchema: z.object({
      requestId: uuidV4Schema('dsh_workbench_invoke 使用的原始 UUID v4 请求 ID'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ requestId }) => {
    const { receipt } = await call('GET', `/v1/workbench/actions/${encodeURIComponent(requestId)}`);
    return textPayload({ receipt });
  });
  return server;
}

function createMikaPhoneMcpServer(client) {
  const call = (...args) => (client || resolveClient()).call(...args);
  const server = new McpServer({ name: 'openbot-mika-phone', version: '0.1.0' }, {
    instructions:
      '通过本机 Bot Studio 桥接控制手机端 Mika / WeMika。先用 openbot_mika_connect 或 openbot_mika_status 核对手机连接，'
      + '再用 openbot_dispatch（目标 Bot「米卡」/ mika-phone）派发手机任务；遇到手机追问用 openbot_mika_answer，运行中追加指令用 openbot_mika_steer。',
  });
  server.registerTool('openbot_mika_status', {
    title: 'Mika 手机连接状态',
    description: '探测手机端 Mika / WeMika 连接状态、暴露工具、设备亮屏解锁状态与当前活跃任务（只读）。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).optional().describe('可选，默认 mika-phone'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ botId } = {}) => {
    const query = botId ? `?botId=${encodeURIComponent(botId)}` : '';
    const status = await call('GET', `/v1/mika/status${query}`);
    return textPayload(status, { structured: true });
  });
  server.registerTool('openbot_mika_connect', {
    title: '连接并绑定 Mika 手机 Bot',
    description: '通过 USB（自动拉起 Mika/WeMika MCP 并建立端口转发）或 Wi-Fi/Relay 地址连接手机，并确保 Bot Studio 中存在「米卡」手机 Bot。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).optional().describe('可选，默认 mika-phone'),
      name: z.string().trim().min(1).max(60).optional().describe('可选 Bot 名称，默认「米卡」'),
      transport: z.enum(['usb', 'http', 'wifi', 'relay']).optional().describe('连接方式，默认 usb'),
      serial: z.string().trim().min(1).max(128).optional().describe('USB 设备序列号（多台设备时必填）'),
      packageName: z.string().trim().min(3).max(128).optional().describe('可选目标包名（如 com.wangzan101.mika 或 com.botstudio.wemika）'),
      localPort: z.number().int().min(1024).max(65535).optional().describe('USB 本地转发端口，默认 8765'),
      magpieRelayPort: z.number().int().min(1024).max(65535).optional().describe('可选，通过 adb reverse 共享本机 Magpie 模型端口（如 3425）'),
      url: z.string().url().optional().describe('Wi-Fi / VPN / 自托管 Relay 的 /mcp 地址'),
      token: z.string().min(8).max(512).optional().describe('Wi-Fi / Relay 方式的 Bearer 令牌'),
      autoUnlock: z.boolean().optional().describe('锁屏时是否尝试调用 mika_unlock_device（需手机端已显式授权）'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (args = {}) => {
    const result = await call('POST', '/v1/mika/connect', args);
    return textPayload(result, { structured: true });
  });
  server.registerTool('openbot_mika_answer', {
    title: '回复手机端 Mika 追问',
    description: '当手机端 Mika 任务进入 waiting_for_answer 时发送回复。不能代替用户在手机上批准付款或敏感确认。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).optional(),
      taskId: z.string().min(1).max(160).optional(),
      text: z.string().trim().min(1).max(4000).describe('回答内容'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    const result = await call('POST', '/v1/mika/answer', args);
    return textPayload(result, { structured: true });
  });
  server.registerTool('openbot_mika_steer', {
    title: '向运行中 Mika 任务追加要求',
    description: '在手机端 Mika 任务 running 期间追加补充要求，保持原任务上下文。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).optional(),
      taskId: z.string().min(1).max(160).optional(),
      text: z.string().trim().min(1).max(4000).describe('补充指令'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    const result = await call('POST', '/v1/mika/steer', args);
    return textPayload(result, { structured: true });
  });
  server.registerTool('openbot_mika_tool', {
    title: '调用手机端 Mika/WeMika 扩展工具',
    description: '直接调用手机端 Mika / WeMika 暴露的指定 MCP 工具（如 mika_device_state、mika_list_tasks 或 WeMika 微信/CRM 工具）。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).optional(),
      name: z.string().trim().min(1).max(120).describe('手机端 MCP 工具名'),
      arguments: z.record(z.string(), z.unknown()).optional().describe('工具参数 JSON 对象'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    const result = await call('POST', '/v1/mika/tool', args);
    return textPayload(result, { structured: true });
  });
  server.registerTool('openbot_mika_wemika_summary', {
    title: 'WeMika 微信与 CRM 概览',
    description: '读取手机端 WeMika 运行状态、已登记联系人、阶段、接管状态及可选 15 维分析（仅 WeMika 可用）。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).optional(),
      query: z.string().trim().min(1).max(120).optional().describe('可选联系人筛选词'),
      limit: z.number().int().min(1).max(100).optional(),
      includeAnalysis: z.boolean().optional(),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ botId, query, limit, includeAnalysis } = {}) => {
    const qs = new URLSearchParams();
    if (botId) qs.set('botId', botId);
    if (query) qs.set('query', query);
    if (limit !== undefined) qs.set('limit', String(limit));
    if (includeAnalysis) qs.set('includeAnalysis', '1');
    const result = await call('GET', '/v1/mika/wemika/summary' + (qs.toString() ? `?${qs}` : ''));
    return textPayload(result, { structured: true });
  });
  server.registerTool('openbot_mika_events', {
    title: '拉取 WeMika 实时事件流',
    description: '按序号游标读取或长轮询手机端 WeMika 的实时 CRM、微信草稿、接管与朋友圈归档事件。',
    inputSchema: z.object({
      botId: z.string().regex(BOT_ID_RE).optional(),
      sinceSeq: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      waitSeconds: z.number().int().min(0).max(25).optional(),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ botId, sinceSeq, limit, waitSeconds } = {}) => {
    const qs = new URLSearchParams();
    if (botId) qs.set('botId', botId);
    if (sinceSeq !== undefined) qs.set('sinceSeq', String(sinceSeq));
    if (limit !== undefined) qs.set('limit', String(limit));
    if (waitSeconds !== undefined) qs.set('waitSeconds', String(waitSeconds));
    const result = await call('GET', '/v1/mika/events' + (qs.toString() ? `?${qs}` : ''));
    return textPayload(result, { structured: true });
  });
  return server;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`Bot Studio CLI 桥 MCP server（stdio）。

MCP 客户端配置示例（Kimi/codex/ZCode 等通用）：
  {"command": "${process.execPath}", "args": ["${require('node:path').resolve(__dirname, '..', 'bin', 'openbot-mcp')}"]}

环境变量 OPENBOT_USER_DATA 可覆盖 Bot Studio 数据目录（默认 ~/Library/Application Support/openbot）。
默认工具：openbot_bots / openbot_dispatch / openbot_task / openbot_cancel / openbot_knowledge_search / openbot_knowledge_read。
工作台模式：--dsh2agent 提供 dsh_workbench_list / dsh_workbench_invoke / dsh_workbench_status。
手机控制模式：--mika 提供 openbot_mika_status / openbot_mika_connect / openbot_mika_answer / openbot_mika_steer / openbot_mika_tool。\n`);
    process.exit(0);
  }
  const server = createOpenBotMcpServer({ dsh2agent: args.includes('--dsh2agent'), mika: args.includes('--mika') });
  await server.connect(new StdioServerTransport());
  // Keep the process alive until the client closes stdio; errors surface on stderr.
}

module.exports = { createOpenBotMcpServer, createMikaPhoneMcpServer, waitForTerminal, main, compactBotEntry, filterBotsPayload };

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`openbot-mcp 启动失败：${error?.code ?? ''} ${error?.message ?? error}\n`);
    process.exit(1);
  });
}
