'use strict';

const { createToolPolicy } = require('./tools');
const { createHash } = require('node:crypto');
const { normalizeMcpServers } = require('./agents');
const sessionIdentities = new WeakMap();
const codexToolScopes = new WeakSet();
const { createComputerToolBridge } = require('./computer-tool-bridge');
const { DSH_WORKBENCH_TOOL_NAMES } = require('./dsh-workbench-tools');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const SETTINGS_INSTRUCTIONS = 'Bot Studio 设置统一通过 openbot_settings MCP 的 settings_manage 管理。' +
  '先用 actionId=settings.describe（json={"query":"设置关键词"}）查找，再精确查询动作参数。' +
  'Primary BOT / 主 BOT 的身份由宿主核验，不由名称、提示词或传入参数决定。' +
  '主 Bot 修复 Claude Code 连接时用 settings.describe 的 domain=targets 核对 Bot 名称和 ID。重名先请用户选择。查 claude.route-status，按返回的 selection 和模型 ID 调用 claude.route-select。宿主会向用户展示 Magpie 转发及 OpenRouter 费用并请求本次确认。不要索取密钥或自动重发旧任务。' +
  '工具中有 claude_bot 且需要 Claude 协作时，用 action=list 列出目标，再用返回的 recipient 提交需要用户确认的文字任务。' +
  '修改后核对实际回读；需要重启、尚未支持、被拒绝或取消时如实说明。' +
  '不能通过 shell 或直接改配置文件绕过这个入口、版本检查或用户授权。' +
  '若工具目录提供 terminal_manage，可用它控制自己的 DSH SuperTerminal 终端及经授权的插件设置；先 status，再按真实状态操作。' +
  '若目录提供 app_connections_list/app_connection_call，只能通过这些工具读取当前 Bot 已获授权的应用；不能取得凭据、创建连接或扩大授权。' +
  '若目录提供 dsh_workbench_list，先读当前绑定的工作台，再用精确动作参数调用。提交后保留原请求 ID 并查询状态。' +
  '若遇到缺少凭据、权限、人工审批或无法自行解决的阻塞，且工具目录提供 notify_human，可先调用 escalation_channels_status，再调用 notify_human 一次向人工发送卡点说明与 2~3 个可执行选择，不要无限重试死循环。';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// Only the session fingerprint omits model knobs and generic settings CAS.
// Per-turn guards must still pin the full live config and each tool still
// resolves its current authority at use. The native executor independently
// verifies the executable, account directory, cwd and every MCP lease.
function createCodexToolAuthorizationScope(bot, { transport, primaryBotId } = {}) {
  if (bot?.agent?.id !== 'codex' || transport !== 'appserver') fail('SETTINGS_HOST_INVALID');
  const { model: _model, reasoningEffort: _agentEffort, ...agent } = bot.agent;
  const { model: _boundModel, revision: _bindingRevision, ...executorBinding } = bot.executorBinding || {};
  const { model: _profileModel, reasoningEffort: _profileEffort, ...workspaceProfile } = bot.agentWorkspaceProfile || {};
  const scope = Object.freeze(canonical({
    kind: 'codex-tool-authority-v1', botId: bot.id, transport, agent,
    executorBinding: bot.executorBinding ? executorBinding : null,
    workspaceBinding: bot.workspaceBinding ?? null,
    workspaceProfile: bot.agentWorkspaceProfile ? workspaceProfile : null,
    workspaceNeedsSetup: bot.agentWorkspaceNeedsSetup ?? null,
    permissionRevision: bot.permissionRevision ?? null, primaryBotId: primaryBotId ?? null,
    executionLocation: bot.executionLocation ?? null, nodeHostId: bot.nodeHostId ?? null,
    toolsEnabled: bot.toolsEnabled ?? null, containerEnabled: bot.containerEnabled ?? null,
    desktopEnabled: bot.desktopEnabled ?? null,
  }));
  codexToolScopes.add(scope);
  return scope;
}

// A turn-local adapter, not a public HTTP endpoint. The caller's bound deps
// must use the same abort signal; cancellation must stop any pending approval
// or asynchronous commit, not merely stop sending its result back to the CLI.
async function createNativeSettingsTools({ botId, guard, signal, nodePath, getDeps, getDshWorkbench, abortRun, onEvent, trackDependency, runId, toolTimeoutMs, sessionScope, appConnections,outboundDelivery, humanEscalation } = {}) {
  if (!botId || typeof guard !== 'function' || typeof getDeps !== 'function') fail('SETTINGS_HOST_INVALID');
  const local = new AbortController();
  const boundSignal = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
  const assertCurrent = () => { if (boundSignal.aborted) fail('ABORTED'); return guard(); };
  assertCurrent();
  const dependencies = getDeps(boundSignal, assertCurrent);
  const deps = Object.fromEntries(Object.keys(dependencies).map(name => [name, typeof dependencies[name]!=='function'?dependencies[name]:(args, context) => {
    // The policy creates this child signal. It may only further restrict the
    // host-bound lifetime, never replace the caller, scope or turn identity.
    const operationSignal = context?.signal ? AbortSignal.any([boundSignal, context.signal]) : boundSignal;
    const current = () => { if (operationSignal.aborted) fail('ABORTED'); return assertCurrent(); };
    current();
    return getDeps(operationSignal, current)[name](args, context);
  }]));
  const workbench = getDshWorkbench?.(boundSignal, assertCurrent);
  if (workbench) deps.dshWorkbenchForTurn = workbench;
  const policy = createToolPolicy({ allowedTools: ['settings_manage', ...(typeof dependencies.claudePeerInvoke==='function'?['claude_bot']:[]), ...(workbench ? DSH_WORKBENCH_TOOL_NAMES : []), ...(typeof dependencies.terminalInvoke === 'function' ? ['terminal_manage'] : []),
    ...(typeof dependencies.desktopPluginInvoke === 'function' ? ['desktop_plugin'] : []),
    ...(appConnections ? ['app_connections_list','app_connection_call'] : []),...(outboundDelivery?['outbound_deliver','outbound_status']:[]),...(humanEscalation?['escalation_channels_status','notify_human']:[])], maxSteps: 64,
    signal: boundSignal, deps, toolTimeoutMs, context: { botId, runId, ...(appConnections ? { appConnections } : {}),...(outboundDelivery?{outboundDelivery}:{}),...(humanEscalation?{humanEscalation}:{}) },
    onEvent, trackDependency, callModel: () => fail('NO_MODEL') });
  let calls = 0;
  const tools = policy.schemas.map(({ function: tool }) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters }));
  const authority = codexToolScopes.has(sessionScope) ? canonical({ authority: sessionScope, tools }) : sessionScope ?? null;
  const scopeSha256 = createHash('sha256').update(JSON.stringify(workbench ? { authority, bindingId: workbench.bindingId } : authority)).digest('hex');
  const bridge = await createComputerToolBridge({ serverName: 'openbot_settings', nodePath,
    nodeEnv: { ELECTRON_RUN_AS_NODE: '1' }, guard: assertCurrent, signal: boundSignal,
    tools,
    call: async (name, args, id, request) => {
      const cancel = () => { local.abort(); abortRun?.(); };
      request.signal.addEventListener('abort', cancel, { once: true });
      try {
        if (request.signal.aborted) cancel();
        assertCurrent();
        if (calls >= 64 || policy.stop !== 'done') fail('SETTINGS_RUN_STOPPED');
        calls++;
        const [call] = policy.acceptReply({ content: '', tool_calls: [{ id, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] });
        const result = await policy.executeCall(call);
        policy.finishBatch();
        assertCurrent();
        // Feedback uses the same redaction as API tools. Never return raw host
        // errors, credentials or hidden configuration to the provider.
        let feedback;
        try { feedback = JSON.parse(result.content); }
        catch (_) { feedback = { ok: false, code: 'SETTINGS_RESULT_LIMIT', error: '设置结果过长，请缩小查询范围。' }; }
        policy.messages.splice(0, Math.max(0, policy.messages.length - 4));
        return { ...feedback, ...(result.outcome?.code ? { code: result.outcome.code } : {}) };
      } finally { request.signal.removeEventListener('abort', cancel); }
    } });
  const sessionIdentity = Object.freeze({ kind: 'native-settings-session' });
  // Only the desktop host can issue this role-bound, personal Codex scope.
  // Do not infer it from an MCP server's advertised name or a model prompt.
  const claude = codexToolScopes.has(sessionScope) && sessionScope.botId === botId &&
    typeof dependencies.claudePeerInvoke === 'function' && typeof dependencies.approveTool === 'function'
    ? { primary: sessionScope.primaryBotId === botId, approve: dependencies.approveTool } : null;
  sessionIdentities.set(sessionIdentity, { servers: JSON.stringify(normalizeMcpServers(bridge.mcpServers)), signal: boundSignal, claude,
    guard: assertCurrent, identity: { capability: 'native-settings-v1', botId,
      scopeSha256 } });
  return { mcpServers: bridge.mcpServers, sessionIdentity, hasClaudePeer: tools.some(tool => tool.name === 'claude_bot'),
    close: () => { local.abort(); return bridge.close(); }, drain: () => bridge.drain(), get calls() { return calls; } };
}
function nativeSettingsSessionIdentity(token, servers) {
  const record = sessionIdentities.get(token);
  const normalized = normalizeMcpServers(servers);
  if (!record || record.signal.aborted || normalized.length !== 1 || normalized[0].name !== 'openbot_settings' ||
      record.servers !== JSON.stringify(normalized)) fail('SETTINGS_SESSION_AUTHORITY_REQUIRED');
  const outcome = record.guard();
  if (outcome && typeof outcome.then === 'function') { Promise.resolve(outcome).catch(() => {}); fail('ASYNC_EXECUTION_GUARD'); }
  return { ...record.identity };
}
function needsPersonalCodexCatalog(token, servers) {
  if (!sessionIdentities.get(token)?.claude) return false;
  nativeSettingsSessionIdentity(token, servers);
  return true;
}
function createCodexClaudeConsent(token, servers, turnSignal) {
  const record = sessionIdentities.get(token);
  if (!record?.claude) return null;
  const assertCurrent = () => nativeSettingsSessionIdentity(token, servers);
  const {botId} = assertCurrent();
  return require('./codex-claude-consent').createClaudeConsent({
    ...record.claude, botId, assertCurrent, signal: AbortSignal.any([record.signal, turnSignal])
  });
}
module.exports = { createNativeSettingsTools, createCodexToolAuthorizationScope, SETTINGS_INSTRUCTIONS,
  nativeSettingsSessionIdentity, needsPersonalCodexCatalog, createCodexClaudeConsent };
