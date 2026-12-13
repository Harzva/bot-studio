'use strict';

// Stdio MCP server that exposes the owner CLI bridge as MCP tools, so MCP
// clients (Kimi CLI, codex, ZCode, ...) can dispatch real text tasks to
// desktop Bots. Every tool call is just the bridge's JSON API under the
// same token and scope rules — no separate authority is created here.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { resolveClient } = require('./cli-bridge-client');
const uiModule = require('./cli-bridge-mcp-ui');
const { createMcpUiPackResolver } = require('./mcp-ui-pack-resolver');
const {
  MCP_APP_MIME_TYPE,
  BOT_DIRECTORY_URI,
  TASK_STATUS_URI,
  buildBotDirectoryHtml,
  buildTaskStatusHtml,
} = uiModule;

function getSpaceWorkspaceUri() {
  try {
    return uiModule.SPACE_WORKSPACE_URI || 'ui://openbot/space-workspace';
  } catch (_) {
    return 'ui://openbot/space-workspace';
  }
}

function renderSpaceWorkspaceHtml(options) {
  return uiModule.buildSpaceWorkspaceHtml(options);
}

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
const SPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const WIKI_ID_RE = /^[\w.:-]{1,128}$/;

function spaceIdSchema(description = '目标空间 ID（"personal" 或已有组织空间 ID）') {
  return z.string().trim().regex(SPACE_ID_RE, 'spaceId 格式无效').describe(description);
}

function stripOkEnvelope(res, keys) {
  const out = {};
  for (const key of keys) {
    if (res && Object.hasOwn(res, key) && res[key] !== undefined) out[key] = res[key];
  }
  return out;
}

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

const VALID_UI_SKINS = new Set(['studio', 'kimi', 'rail', 'terminal']);

function taskTextPayload(response) {
  const task = response?.task;
  const hasRecentTasks = Array.isArray(response?.recentTasks);
  const recentTasks = hasRecentTasks ? response.recentTasks : (task ? [task] : []);
  const recentTasksError = response?.recentTasksError || (!hasRecentTasks ? 'RECENT_TASKS_UNAVAILABLE' : null);
  const uiSkin = typeof response?.uiSkin === 'string' && response.uiSkin ? response.uiSkin : null;
  return textPayload({
    task,
    recentTasks,
    ...(uiSkin ? { uiSkin } : {}),
    ...(recentTasksError ? { recentTasksError } : {}),
  }, { structured: true });
}

async function readInitialUiSkin(resolved) {
  try {
    const res = await resolved.call('GET', '/v1/ui-preferences');
    const skin = typeof res?.mcpUiSkin === 'string' ? res.mcpUiSkin.trim().toLowerCase() : '';
    return VALID_UI_SKINS.has(skin) ? skin : 'studio';
  } catch (_) {
    return 'studio';
  }
}

async function waitForTerminal(client, id, timeoutSeconds, { envelope = false } = {}) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const response = await client.call('GET', `/v1/tasks/${encodeURIComponent(id)}`);
    const { task } = response;
    if (TERMINAL.has(task.status) || (task.status === 'queued' && task.queueBlock?.code === 'EXECUTOR_OUTCOME_UNKNOWN')) {
      return envelope ? response : task;
    }
    if (Date.now() > deadline) {
      const timedOut = { ...task, status: 'wait-timeout', note: `等待超时（${timeoutSeconds}s）；尚未收到任务的最终结果，用 openbot_task 查询 ${id}，不要重复派发。` };
      return envelope ? { ...response, task: timedOut } : timedOut;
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
    avatar: entry.avatar || '',
    color: entry.color || '',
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
    ...(entry.reason === 'EXECUTOR_OUTCOME_UNKNOWN' && entry.action === 'review-previous'
      ? { action: entry.action, message: entry.message } : {}),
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
    const includeWorkspace = params.includeWorkspace === true;
    list = list.filter(entry => {
      if (!entry) return false;
      const textOk = entry.textAvailable === true
        || (entry.textAvailable === undefined && entry.available === true);
      if (textOk) return true;
      return includeWorkspace && entry.workspaceAvailable === true;
    });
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

function createOpenBotMcpServer({ client, dsh2agent = false, mika = false, codexThreadId = process.env.CODEX_THREAD_ID, delegationToken = process.env.OPENBOT_DELEGATION_TOKEN, uiPackResolver = null, uiPacksRoot = undefined, uiPackTrustKeys = undefined, devMcpUiDir = null, onUiPackAudit = null } = {}) {
  if (dsh2agent) return createDshWorkbenchMcpServer(client);
  if (mika) return createMikaPhoneMcpServer(client);
  const resolved = client || { call: (...args) => resolveClient().call(...args) };
  const resolvedDelegationToken = typeof delegationToken === 'string' && delegationToken.trim() ? delegationToken.trim() : '';
  const resolvedCodexThreadId = typeof codexThreadId === 'string' && codexThreadId.trim() ? codexThreadId.trim() : '';
  const spaceWorkspaceUri = getSpaceWorkspaceUri();
  const packResolver = uiPackResolver || createMcpUiPackResolver({
    ...(uiPacksRoot ? { packsRoot: uiPacksRoot } : {}),
    ...(uiPackTrustKeys ? { trustKeys: uiPackTrustKeys } : {}),
    devDir: devMcpUiDir,
    seedBuilders: {
      [BOT_DIRECTORY_URI]: buildBotDirectoryHtml,
      [TASK_STATUS_URI]: buildTaskStatusHtml,
      [spaceWorkspaceUri]: renderSpaceWorkspaceHtml,
    },
    onAudit: onUiPackAudit || (event => {
      if (event?.level === 'warn') {
        process.stderr.write(`[botstudio-mcp] ui-pack audit ${event.code || 'WARN'}: ${event.message || ''}\n`);
      }
    }),
  });
  const dispatchCallOptions = () => {
    const headers = {};
    if (resolvedDelegationToken) headers['X-OpenBot-Delegation-Token'] = resolvedDelegationToken;
    if (resolvedCodexThreadId) headers['X-OpenBot-Codex-Thread-Id'] = resolvedCodexThreadId;
    return Object.keys(headers).length ? [{ headers }] : [];
  };
  const server = new McpServer({ name: 'openbot-cli-bridge', version: '0.1.0' }, { instructions:
    '通过本机 Bot Studio CLI 桥把真实多步任务派发给桌面 Bot。'
    + '先用 openbot_bots 按 bot 名称或 query 职责查找本次需要的 Bot（需要同时包含原生工程 Bot 时传 includeWorkspace:true）；只有明确浏览全部时才传 all:true。'
    + '要让 Bot 在真实代码库工作，请传入本机绝对目录 workspace：原生执行器 Bot（Codex Bot / Kimi Code Bot / Antigravity CLI Bot / 本机验收 Bot 等）会在该目录运行真实原生 Agent；'
    + 'DSH/API Bot（SWEBot / GitOpsBot / DshBot 等）会自动装配真实工作区工具（默认 read-only，传 accessMode:"workspace-write" 可写文件与跑命令）。'
    + '每个子任务生成独立 UUID v4 requestId 可并行异步派发多个 Bot，再用 openbot_task({ requestId }) 查询原请求或任务 ID。'
    + '要直接操作 Bot Studio 自身设置（创建 Bot、改技能/设定/偏好），请使用无头控制平面工具 openbot_settings_describe / openbot_settings_read / openbot_settings_update / openbot_settings_action，并用 openbot_settings_receipt 按原 requestId 核查不可篡改回执（区别于带交互界面的 MCP Apps 卡片）。' });
  server.registerResource(
    'openbot-bot-directory',
    BOT_DIRECTORY_URI,
    {
      title: 'Bot Studio Bot 能力目录',
      description: '交互式桌面 Bot 与技能能力目录卡片（支持搜索、可派单过滤与刷新）。',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => {
      const initialSkin = await readInitialUiSkin(resolved);
      return {
        contents: [{
          uri: BOT_DIRECTORY_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: packResolver.resolveHtml(BOT_DIRECTORY_URI, { initialSkin }),
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
        }],
      };
    }
  );
  server.registerResource(
    'openbot-task-status',
    TASK_STATUS_URI,
    {
      title: 'Bot Studio 子任务状态卡片',
      description: '交互式子任务进度、耗时、Token 用量与结果预览卡片（支持刷新与取消）。',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => {
      const initialSkin = await readInitialUiSkin(resolved);
      return {
        contents: [{
          uri: TASK_STATUS_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: packResolver.resolveHtml(TASK_STATUS_URI, { initialSkin }),
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
        }],
      };
    }
  );
  server.registerResource(
    'openbot-space-workspace',
    spaceWorkspaceUri,
    {
      title: 'Bot Studio 空间协作工作台',
      description: '交互式 Bot Space 成员、群聊动态、协同任务与共享知识工作台卡片。',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => {
      const initialSkin = await readInitialUiSkin(resolved);
      return {
        contents: [{
          uri: spaceWorkspaceUri,
          mimeType: MCP_APP_MIME_TYPE,
          text: packResolver.resolveHtml(spaceWorkspaceUri, { initialSkin }),
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
        }],
      };
    }
  );
  server.registerTool('openbot_bots', {
    title: 'Bot Studio Bot 列表',
    description: '按 bot 名称或 query 职责查询本次任务需要的 Bot；关键词默认最多返回 3 个匹配。无目标时只返回目录提示。明确需要全部时传 all:true。',
    inputSchema: z.object({
      all: z.boolean().optional().describe('明确浏览完整授权目录时使用；已有筛选条件仍然生效'),
      bot: z.string().trim().min(1).max(120).optional().describe('按 Bot 名称或 ID 精确筛选（不区分大小写）'),
      query: z.string().trim().min(1).max(200).optional().describe('按名称、职责摘要、模型或已启用技能关键词筛选（空格分隔多词须同时命中）'),
      onlyDispatchable: z.boolean().optional().describe('为 true 时仅返回当前可经 openbot_dispatch 派发文字任务的 Bot（textAvailable=true）'),
      includeWorkspace: z.boolean().optional().describe('配合 onlyDispatchable:true 使用时，同时包含支持 workspace 工程派单的原生执行器 Bot（Codex / Kimi / Antigravity 等）'),
      compact: z.boolean().optional().describe('为 true 时省略冗余策略字段与长技能摘要，压缩返回体积'),
      limit: z.number().int().positive().max(100).optional().describe('最多返回的 Bot 数量（1-100）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async (args = {}) => {
    const { bots } = await resolved.call('GET', '/v1/bots');
    return textPayload(filterBotsPayload(bots, args), { structured: true });
  });
  server.registerTool('openbot_dispatch', {
    title: 'Bot Studio 派发任务',
    description: '把一条任务派发给指定 Bot（支持传入本机绝对目录 workspace 与可选 accessMode 让原生 Bot 或 DSH Bot 执行真实多步工程工作）。指定 requestId 立即返回受理回执，用 openbot_task 查原 ID；省略 requestId 等待终态。',
    inputSchema: z.object({
      bot: z.string().min(1).describe('Bot 名称或 ID（须已存在于 Bot Studio）'),
      text: z.string().min(1).max(20000).describe('任务内容'),
      workspace: z.string().trim().min(1).max(4096).optional().describe('可选的本机绝对工程目录路径。派给原生执行器 Bot（Codex/Kimi/Antigravity）会在该目录执行真实原生 Agent；派给 DSH/API Bot 会自动装配真实工作区工具（默认 read-only，传 workspace-write 可写文件与跑命令）。'),
      accessMode: z.enum(['read-only', 'workspace-write']).optional().describe('DSH/API Bot 配合 workspace 时的权限档位：read-only（只读列目录/搜代码/读文件）或 workspace-write（工作区内写文件与受控命令）。'),
      waitSeconds: z.number().int().positive().max(3600).optional().describe('等待终态的秒数，默认 600'),
      requestId: uuidV4Schema('异步派单时生成并保留此 UUID，重复提交须沿用原参数').optional(),
      parentThreadId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).optional()
        .describe('可选的 Codex 原生线程 ID，通常从当前宿主环境取得，由 Studio 核验'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: TASK_STATUS_URI } },
  }, async ({ bot, text, waitSeconds, requestId, parentThreadId, workspace, accessMode }) => {
    if (accessMode !== undefined && !workspace) {
      throw new Error('指定 accessMode 时必须同时提供绝对工程目录 workspace。');
    }
    let effectiveAccessMode = accessMode;
    if (workspace && effectiveAccessMode === undefined) {
      try {
        const botRes = await resolved.call('GET', '/v1/bots/' + encodeURIComponent(bot));
        if (botRes?.bot?.textAvailable === true && !botRes?.bot?.workspaceAvailable &&
            botRes.bot.reason !== 'EXECUTOR_OUTCOME_UNKNOWN') {
          effectiveAccessMode = 'read-only';
        }
      } catch (_) {}
    }
    const workspaceFields = {
      ...(workspace ? { workspace } : {}),
      ...(effectiveAccessMode ? { accessMode: effectiveAccessMode } : {}),
    };
    if (requestId || parentThreadId) {
      if (!requestId || waitSeconds !== undefined || (parentThreadId && resolvedCodexThreadId && parentThreadId !== resolvedCodexThreadId)) {
        throw new Error('异步派单需要 requestId，不能同时指定 waitSeconds，父会话必须与当前宿主一致。');
      }
      const isNativeWorkspace = Boolean(workspace && !effectiveAccessMode);
      const threadId = parentThreadId || (isNativeWorkspace ? '' : resolvedCodexThreadId);
      const response = await resolved.call('POST', '/v1/tasks', {
        bot,
        text,
        requestId,
        ...workspaceFields,
        ...(threadId ? { parentThreadId: threadId } : {}),
      }, ...dispatchCallOptions());
      return taskTextPayload(response);
    }
    const { task } = await resolved.call('POST', '/v1/tasks', {
      bot,
      text,
      ...workspaceFields,
    }, ...dispatchCallOptions());
    const response = await waitForTerminal(resolved, task.id, waitSeconds ?? WAIT_DEFAULT_SECONDS, { envelope: true });
    return taskTextPayload(response);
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
    const response = await resolved.call('GET', route);
    return taskTextPayload(response);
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
  server.registerTool('openbot_ui_skin', {
    title: 'Bot Studio 展示皮肤',
    description: '读取或切换 MCP 卡片展示皮肤（仅供 MCP App 界面调用）。',
    inputSchema: z.object({
      skin: z.enum(['studio', 'kimi', 'rail', 'terminal']).optional().describe('目标展示皮肤；省略时仅读取当前保存的皮肤'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  }, async ({ skin } = {}) => {
    const res = skin
      ? await resolved.call('PUT', '/v1/ui-preferences', { mcpUiSkin: skin })
      : await resolved.call('GET', '/v1/ui-preferences');
    return textPayload({
      mcpUiSkin: res?.mcpUiSkin || 'studio',
      availableSkins: res?.availableSkins || ['studio', 'kimi', 'rail', 'terminal'],
      updatedAt: res?.updatedAt ?? null,
    }, { structured: true });
  });
  server.registerTool('openbot_spaces', {
    title: 'Bot Studio 空间列表',
    description: '发现本机个人空间及组织协作空间（只读，返回空间摘要、成员数、活跃任务数与共享知识数）。',
    inputSchema: z.object({
      query: z.string().trim().min(1).max(200).optional().describe('按空间名称、ID 或描述关键词筛选'),
      includePersonal: z.boolean().optional().describe('是否包含个人空间（默认 true）'),
      limit: z.number().int().min(1).max(50).optional().describe('最多返回的空间数量（1-50）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ query, includePersonal, limit } = {}) => {
    const qs = new URLSearchParams();
    if (query) qs.set('query', query);
    if (includePersonal !== undefined) qs.set('includePersonal', String(includePersonal));
    if (limit !== undefined) qs.set('limit', String(limit));
    const res = await resolved.call('GET', '/v1/spaces' + (qs.toString() ? `?${qs}` : ''));
    return textPayload(stripOkEnvelope(res, ['spaces', 'total', 'uiSkin']), { structured: true });
  });
  server.registerTool('openbot_space_overview', {
    title: 'Bot Studio 空间概览',
    description: '读取指定空间的成员、最近群聊消息、协同任务与共享知识摘要（需显式传入 spaceId）。',
    inputSchema: z.object({
      spaceId: spaceIdSchema(),
      messageLimit: z.number().int().min(1).max(50).optional().describe('返回最近消息条数（1-50）'),
      taskLimit: z.number().int().min(1).max(50).optional().describe('返回任务条数（1-50）'),
      wikiLimit: z.number().int().min(1).max(50).optional().describe('返回共享知识页条数（1-50）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: { ui: { resourceUri: spaceWorkspaceUri } },
  }, async ({ spaceId, messageLimit, taskLimit, wikiLimit }) => {
    const qs = new URLSearchParams();
    if (messageLimit !== undefined) qs.set('messageLimit', String(messageLimit));
    if (taskLimit !== undefined) qs.set('taskLimit', String(taskLimit));
    if (wikiLimit !== undefined) qs.set('wikiLimit', String(wikiLimit));
    const res = await resolved.call('GET', `/v1/spaces/${encodeURIComponent(spaceId)}` + (qs.toString() ? `?${qs}` : ''));
    return textPayload(stripOkEnvelope(res, ['view', 'uiSkin', 'space', 'members', 'messages', 'nextSeq', 'tasks', 'wiki']), { structured: true });
  });
  server.registerTool('openbot_space_messages', {
    title: 'Bot Studio 空间群聊消息',
    description: '按序号游标读取或长轮询指定空间的群聊消息（只读，支持 sinceSeq 增量与最长 30s 等待）。',
    inputSchema: z.object({
      spaceId: spaceIdSchema(),
      sinceSeq: z.number().int().min(0).optional().describe('起始序号，仅返回大于该序号的新消息'),
      limit: z.number().int().min(1).max(100).optional().describe('最多返回条数（1-100）'),
      waitSeconds: z.number().int().min(0).max(30).optional().describe('无新消息时最多等待秒数（0-30）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: { ui: { resourceUri: spaceWorkspaceUri } },
  }, async ({ spaceId, sinceSeq, limit, waitSeconds }) => {
    const qs = new URLSearchParams();
    if (sinceSeq !== undefined) qs.set('sinceSeq', String(sinceSeq));
    if (limit !== undefined) qs.set('limit', String(limit));
    if (waitSeconds !== undefined) qs.set('waitSeconds', String(waitSeconds));
    const timeoutMs = ((waitSeconds ?? 0) + 10) * 1000;
    const res = await resolved.call(
      'GET',
      `/v1/spaces/${encodeURIComponent(spaceId)}/messages` + (qs.toString() ? `?${qs}` : ''),
      undefined,
      { timeoutMs }
    );
    return textPayload(stripOkEnvelope(res, ['view', 'uiSkin', 'space', 'members', 'messages', 'nextSeq', 'hasMore']), { structured: true });
  });
  server.registerTool('openbot_space_post', {
    title: 'Bot Studio 空间发消息',
    description: '向指定空间群聊发送消息（支持幂等 requestId、可选 targetBot 触发成员回复、callerName 外部来源署名与 [@Name](#member:id) 提及）。',
    inputSchema: z.object({
      spaceId: spaceIdSchema(),
      text: z.string().trim().min(1).max(8000).describe('消息正文（1-8000 字符，禁止包含凭据）'),
      requestId: uuidV4Schema('幂等请求 ID（UUID v4）'),
      targetBot: z.string().trim().min(1).max(120).optional().describe('可选目标空间成员 Bot 名称或 ID'),
      callerName: z.string().trim().min(1).max(60).optional().describe('可选外部调用方署名（1-60 字符）'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: spaceWorkspaceUri } },
  }, async ({ spaceId, text, requestId, targetBot, callerName }) => {
    const res = await resolved.call('POST', `/v1/spaces/${encodeURIComponent(spaceId)}/messages`, {
      text,
      requestId,
      ...(targetBot !== undefined ? { targetBot } : {}),
      ...(callerName !== undefined ? { callerName } : {}),
    });
    return textPayload(
      stripOkEnvelope(res, ['view', 'uiSkin', 'space', 'members', 'posted', 'messages', 'nextSeq', 'idempotentReplay']),
      { structured: true }
    );
  });
  server.registerTool('openbot_space_dispatch', {
    title: 'Bot Studio 空间派发任务',
    description: '在指定空间内向成员 Bot 派发任务（校验空间成员身份并记录 spaceId，支持同步等待或异步 requestId）。',
    inputSchema: z.object({
      spaceId: spaceIdSchema(),
      bot: z.string().trim().min(1).max(120).describe('空间内成员 Bot 名称或 ID'),
      text: z.string().min(1).max(20000).describe('任务内容'),
      requestId: uuidV4Schema('异步派单时生成并保留此 UUID，重复提交须沿用原参数').optional(),
      workspace: z.string().trim().min(1).max(4096).optional().describe('可选本机绝对工程目录路径'),
      accessMode: z.enum(['read-only', 'workspace-write']).optional().describe('DSH/API Bot 配合 workspace 时的权限档位'),
      waitSeconds: z.number().int().positive().max(3600).optional().describe('同步等待终态的秒数，默认 600'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: spaceWorkspaceUri } },
  }, async ({ spaceId, bot, text, requestId, workspace, accessMode, waitSeconds }) => {
    if (accessMode !== undefined && !workspace) {
      throw new Error('指定 accessMode 时必须同时提供绝对工程目录 workspace。');
    }
    if (requestId && waitSeconds !== undefined) {
      throw new Error('异步派单不能同时指定 waitSeconds。');
    }
    let effectiveAccessMode = accessMode;
    if (workspace && effectiveAccessMode === undefined) {
      try {
        const botRes = await resolved.call('GET', '/v1/bots/' + encodeURIComponent(bot));
        if (botRes?.bot?.textAvailable === true && !botRes?.bot?.workspaceAvailable &&
            botRes.bot.reason !== 'EXECUTOR_OUTCOME_UNKNOWN') {
          effectiveAccessMode = 'read-only';
        }
      } catch (_) {}
    }
    const workspaceFields = {
      ...(workspace ? { workspace } : {}),
      ...(effectiveAccessMode ? { accessMode: effectiveAccessMode } : {}),
    };
    const initialRes = await resolved.call('POST', `/v1/spaces/${encodeURIComponent(spaceId)}/dispatch`, {
      bot,
      text,
      ...(requestId ? { requestId } : {}),
      ...workspaceFields,
    }, ...dispatchCallOptions());
    if (requestId) {
      return textPayload(
        stripOkEnvelope(initialRes, ['view', 'uiSkin', 'space', 'members', 'task', 'tasks']),
        { structured: true }
      );
    }
    const terminalEnv = await waitForTerminal(resolved, initialRes.task.id, waitSeconds ?? WAIT_DEFAULT_SECONDS, { envelope: true });
    const terminalTask = {
      ...initialRes.task,
      ...(terminalEnv?.task || {}),
      avatar: terminalEnv?.task?.avatar || terminalEnv?.task?.botAvatar || initialRes.task?.avatar || '',
      color: terminalEnv?.task?.color || terminalEnv?.task?.botColor || initialRes.task?.color || '',
      spaceId,
    };
    let freshTasks = Array.isArray(initialRes.tasks) ? initialRes.tasks : [];
    let freshMembers = initialRes.members;
    let freshSpace = initialRes.space;
    let freshSkin = terminalEnv?.uiSkin || initialRes.uiSkin;
    try {
      const overview = await resolved.call('GET', `/v1/spaces/${encodeURIComponent(spaceId)}?taskLimit=50&messageLimit=1&wikiLimit=1`);
      if (Array.isArray(overview?.tasks)) freshTasks = overview.tasks;
      if (Array.isArray(overview?.members)) freshMembers = overview.members;
      if (overview?.space) freshSpace = overview.space;
      if (overview?.uiSkin) freshSkin = overview.uiSkin;
    } catch (_) {
      freshTasks = freshTasks.some(t => t.id === terminalTask.id)
        ? freshTasks.map(t => (t.id === terminalTask.id ? terminalTask : t))
        : [terminalTask, ...freshTasks];
    }
    return textPayload({
      view: 'tasks',
      uiSkin: freshSkin,
      space: freshSpace,
      members: freshMembers,
      task: terminalTask,
      tasks: freshTasks,
    }, { structured: true });
  });
  server.registerTool('openbot_space_knowledge_search', {
    title: 'Bot Studio 空间知识检索',
    description: '按显式 spaceId 检索该空间已发布的共享知识页（只读）。',
    inputSchema: z.object({
      spaceId: spaceIdSchema(),
      query: z.string().trim().max(200).optional().describe('可选检索关键词（省略时列出已发布共享知识页）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: { ui: { resourceUri: spaceWorkspaceUri } },
  }, async ({ spaceId, query }) => {
    const q = typeof query === 'string' ? query : '';
    const res = await resolved.call('GET', `/v1/spaces/${encodeURIComponent(spaceId)}/knowledge/search?q=${encodeURIComponent(q)}`);
    return textPayload(stripOkEnvelope(res, ['view', 'uiSkin', 'space', 'query', 'pages']), { structured: true });
  });
  server.registerTool('openbot_space_knowledge_read', {
    title: 'Bot Studio 空间知识读取',
    description: '按显式 spaceId 与条目 ID 读取空间共享知识页全文 Markdown 与修订（只读）。',
    inputSchema: z.object({
      spaceId: spaceIdSchema(),
      id: z.string().trim().regex(WIKI_ID_RE, '知识条目 ID 格式无效').describe('知识条目 ID'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: { ui: { resourceUri: spaceWorkspaceUri } },
  }, async ({ spaceId, id }) => {
    const res = await resolved.call('GET', `/v1/spaces/${encodeURIComponent(spaceId)}/knowledge/pages/${encodeURIComponent(id)}`);
    return textPayload(stripOkEnvelope(res, ['view', 'uiSkin', 'space', 'page']), { structured: true });
  });
  server.registerTool('openbot_settings_describe', {
    title: 'Bot Studio 控制平面能力目录',
    description: '发现 Bot Studio 自身设置与管理动作（无头控制平面只读发现），含 bridgeTier（read-only / owner-direct / desktop-confirm）及参数约束。',
    inputSchema: z.object({
      domain: z.string().trim().min(1).max(64).optional().describe('可选域过滤（如 bot / targets / appearance / connections / execution / skills / files / plugins）'),
      query: z.string().trim().min(1).max(200).optional().describe('可选搜索词'),
      actionId: z.string().trim().regex(ACTION_ID_RE, 'actionId 格式无效').optional().describe('可选精确动作 ID'),
      offset: z.number().int().min(0).optional().describe('分页偏移'),
      limit: z.number().int().min(1).max(20).optional().describe('每页数量（1-20）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async (args = {}) => {
    const qs = new URLSearchParams();
    for (const key of ['domain', 'query', 'actionId']) {
      if (args[key] !== undefined) qs.set(key, String(args[key]));
    }
    if (args.offset !== undefined) qs.set('offset', String(args.offset));
    if (args.limit !== undefined) qs.set('limit', String(args.limit));
    const res = await resolved.call('GET', '/v1/settings/describe' + (qs.toString() ? `?${qs}` : ''));
    return textPayload(res, { structured: true });
  });
  server.registerTool('openbot_settings_read', {
    title: '读取 Bot Studio 配置状态',
    description: '读取指定 Bot 类（class）、空间实例（instance）、工作空间 Profile（workspace）或全局偏好（preferences）及其修订版本 revision（无头只读）。',
    inputSchema: z.object({
      target: z.enum(['class', 'instance', 'workspace', 'preferences']).optional().describe('配置对象类型，默认 class'),
      botId: z.string().regex(BOT_ID_RE).optional().describe('目标 Bot ID（target=class/instance 时可选，默认主脑）'),
      spaceId: spaceIdSchema('目标工作空间 ID（target=instance/workspace 时使用）').optional(),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async (args = {}) => {
    const qs = new URLSearchParams();
    for (const key of ['target', 'botId', 'spaceId']) {
      if (args[key] !== undefined) qs.set(key, String(args[key]));
    }
    const res = await resolved.call('GET', '/v1/settings/read' + (qs.toString() ? `?${qs}` : ''));
    return textPayload(res, { structured: true });
  });
  server.registerTool('openbot_settings_update', {
    title: '修改 Bot Studio 配置（带回执）',
    description: '无头控制平面 CAS 修改：以调用方提供的 UUID v4 requestId 与 expectedRevision 修改 Bot 类/实例/工作空间/偏好，返回可追溯结构化回执（非 MCP App 可视卡片）。',
    inputSchema: z.object({
      requestId: uuidV4Schema('调用方生成的 UUID v4 幂等请求 ID'),
      target: z.enum(['class', 'instance', 'workspace', 'preferences']).optional().describe('配置对象类型，默认 class'),
      botId: z.string().regex(BOT_ID_RE).optional().describe('目标 Bot ID'),
      spaceId: spaceIdSchema('目标工作空间 ID').optional(),
      expectedRevision: z.number().int().min(0).describe('openbot_settings_read 返回的当前 revision'),
      patch: z.record(z.string(), z.unknown()).describe('待更新的配置字段补丁 JSON 对象'),
      bindings: z.record(z.string(), z.unknown()).optional().describe('仅 workspace 支持的角色绑定'),
      allowDesktopApproval: z.boolean().optional().describe('涉及权限提升时是否允许弹窗等待桌面端确认（默认 false，失败关闭）'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    const timeoutMs = args.allowDesktopApproval === true ? 120000 : 30000;
    const res = await resolved.call('POST', '/v1/settings/update', args, { timeoutMs });
    return textPayload(res, { structured: true });
  });
  server.registerTool('openbot_settings_action', {
    title: '执行 Bot Studio 管理动作（带回执）',
    description: '无头控制平面执行：以调用方提供的 UUID v4 requestId 执行 audited ownerAction（如 bot.create / skills.add / bot.hide），立即落盘并返回完整回执（非 MCP App 可视卡片）。高风险动作默认 fail-closed，除非桌面确认。',
    inputSchema: z.object({
      requestId: uuidV4Schema('调用方生成的 UUID v4 幂等请求 ID'),
      actionId: z.string().regex(ACTION_ID_RE, 'actionId 格式无效').describe('openbot_settings_describe 列出的 ownerAction ID'),
      args: z.record(z.string(), z.unknown()).optional().describe('动作参数 JSON 对象'),
      allowDesktopApproval: z.boolean().optional().describe('Tier-2 高风险动作是否允许触发桌面端人工确认弹窗（默认 false）'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    const timeoutMs = args.allowDesktopApproval === true ? 120000 : 30000;
    const res = await resolved.call('POST', '/v1/settings/action', args, { timeoutMs });
    return textPayload(res, { structured: true });
  });
  server.registerTool('openbot_settings_receipt', {
    title: '查询 Bot Studio 设置回执',
    description: '按原始 UUID v4 requestId 查询控制平面设置回执（或省略 requestId 列出近期回执）；只读不重试。',
    inputSchema: z.object({
      requestId: uuidV4Schema('openbot_settings_action 或 openbot_settings_update 使用的原 UUID v4 请求 ID').optional(),
      limit: z.number().int().min(1).max(100).optional().describe('省略 requestId 时返回的近期回执条数（1-100）'),
    }).strict(),
    annotations: READ_ONLY_ANNOTATIONS,
  }, async ({ requestId, limit } = {}) => {
    if (requestId) {
      const res = await resolved.call('GET', `/v1/settings/receipts/${encodeURIComponent(requestId)}`);
      return textPayload(res, { structured: true });
    }
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : '';
    const res = await resolved.call('GET', `/v1/settings/receipts${qs}`);
    return textPayload(res, { structured: true });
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

function parseDevMcpUiDirArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dev-mcp-ui-dir' && typeof args[i + 1] === 'string' && args[i + 1].trim()) {
      return args[i + 1].trim();
    }
    if (typeof arg === 'string' && arg.startsWith('--dev-mcp-ui-dir=')) {
      const value = arg.slice('--dev-mcp-ui-dir='.length).trim();
      if (value) return value;
    }
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`Bot Studio CLI 桥 MCP server（stdio）。

MCP 客户端配置示例（Kimi/codex/ZCode 等通用）：
  {"command": "${process.execPath}", "args": ["${require('node:path').resolve(__dirname, '..', 'bin', 'openbot-mcp')}"]}

环境变量 OPENBOT_USER_DATA 可覆盖 Bot Studio 数据目录（默认 ~/Library/Application Support/openbot）。
默认工具：openbot_bots / openbot_dispatch / openbot_task / openbot_cancel / openbot_knowledge_search / openbot_knowledge_read / openbot_settings_describe / openbot_settings_read / openbot_settings_update / openbot_settings_action / openbot_settings_receipt。
工作台模式：--dsh2agent 提供 dsh_workbench_list / dsh_workbench_invoke / dsh_workbench_status。
手机控制模式：--mika 提供 openbot_mika_status / openbot_mika_connect / openbot_mika_answer / openbot_mika_steer / openbot_mika_tool。
本地调试模式：--dev-mcp-ui-dir <绝对目录> 仅在单进程显式调试时覆盖 MCP 卡片 HTML（强制注入 [DEV OVERRIDE] 水印；正式态忽略环境变量覆盖）。\n`);
    process.exit(0);
  }
  const devMcpUiDir = parseDevMcpUiDirArg(args);
  if (devMcpUiDir) {
    process.stderr.write(`[botstudio-mcp] [DEV OVERRIDE] Loading unverified local MCP UI from ${devMcpUiDir}\n`);
  }
  const server = createOpenBotMcpServer({ dsh2agent: args.includes('--dsh2agent'), mika: args.includes('--mika'), devMcpUiDir });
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
