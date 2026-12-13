'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const agents = require('./agents');
const { diagnoseAgentFailure } = require('./agent-error-remediation');
const { readCodexProjectAdvice } = require('./codex-project-session-advice');
const { sha } = require('./unified-provenance');
const {
  MAX_DELEGATION_DEPTH,
  assertCanDelegate,
  getActiveDelegationContext,
  runWithDelegationContext,
  createOpenBotMcpLease,
} = require('./delegation-guard');

const LOCAL_AGENT_TOOL_NAMES = Object.freeze(['local_agent_list', 'local_agent_run']);
const AUTO_ORDER = Object.freeze(['opencode', 'pi', 'gemini', 'kimi', 'qwen', 'codex', 'agy', 'claude', 'grok', 'workbuddy', 'codebuddy']);
const fail = (code, message) => Object.assign(new Error(message), { code });
function resolveLocalAgentTransport(spec, info, hasCodexAppServer = false) {
  if (!spec) return null;
  // Codex 只走官方 App Server；不再回落到 `codex exec` CLI。
  if (spec.id === 'codex') return spec.appserver && hasCodexAppServer ? 'appserver' : null;
  if (spec.acp && (info?.transports?.acp || spec.defaultTransport === 'acp' || spec.id === 'agy' || !spec.cli)) {
    return 'acp';
  }
  if (spec.cli && (info?.transports?.cli || !spec.acp)) {
    return 'cli';
  }
  return spec.acp ? 'acp' : 'cli';
}

function sanitizedEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.CODEX_HOME;
  delete env.CFFIXED_USER_HOME;
  delete env.OPENBOT_DELEGATION_TOKEN;
  return env;
}

function resolveCallerDelegationContext({ context, delegationContext, getDelegationContext, delegationRegistry, botId } = {}) {
  if (context?.delegationToken) {
    if (!delegationRegistry || typeof delegationRegistry.verifyToken !== 'function') {
      throw fail('DELEGATION_TOKEN_INVALID', '委派令牌无效：宿主未启用委派注册表');
    }
    return delegationRegistry.verifyToken(context.delegationToken);
  }
  const explicit = context?.delegationContext || delegationContext || (typeof getDelegationContext === 'function' ? getDelegationContext() : null);
  const active = explicit || getActiveDelegationContext();
  if (active && Array.isArray(active.chain) && active.chain.length) {
    return active;
  }
  return {
    spaceId: 'personal',
    chain: botId ? [{ kind: 'bot', id: String(botId) }] : [],
    depth: botId ? 1 : 0,
    parentThreadId: active?.parentThreadId || null,
    parentNativeThreadId: active?.parentNativeThreadId || null,
    parentRunId: active?.parentRunId || null,
    rootId: active?.rootId || null,
    cwd: active?.cwd || null,
  };
}

const LIST_SCHEMA = {
  type: 'object',
  properties: {
    codexProject: {
      type: 'object',
      description: '只读查询这个 BOT 有权访问的精确工程工作树。用无参数调用获取关联工作树或工程任务。用任务权限查询时包含 taskId。',
      properties: { projectId: { type: 'string' }, rootId: { type: 'string' }, taskId: { type: 'string' } },
      required: ['projectId', 'rootId'],
      additionalProperties: false
    }
  },
  additionalProperties: false
};

const RUN_SCHEMA = {
  type: 'object',
  properties: {
    agentId: {
      type: 'string',
      description: '本机已安装的智能体 ID（如 codex、agy、gemini、claude、kimi、qwen 等）；传 auto 自动选择本机智能体。'
    },
    prompt: {
      type: 'string',
      minLength: 1,
      maxLength: 24000,
      description: '派发给本机智能体执行的任务提示词。'
    },
    projectTask: {
      type: 'object',
      description: '明确的工程子任务委派。先从 local_agent_list 获取当前 BOT 的任务及已授权目录。会返回可追踪 Run，结果回到工程会话。',
      properties: {
        taskId: { type: 'string' },
        rootId: { type: 'string' },
        requestId: { type: 'string', description: '本次委派稳定请求 ID；查证前保持相同值' },
        openbotMcpEnabled: { type: 'boolean', description: '可选：显式指定是否为工程会话注入 openbot-mcp' }
      },
      required: ['taskId', 'rootId', 'requestId'],
      additionalProperties: false
    },
    openbotMcpEnabled: {
      type: 'boolean',
      description: '可选：显式覆盖工程子任务的 openbot-mcp 自动注入开关'
    },
    timeoutMs: {
      type: 'integer',
      minimum: 5000,
      maximum: 120000,
      description: '超时毫秒数，默认 60000（最高 120000）。'
    }
  },
  required: ['prompt'],
  additionalProperties: false
};

function createLocalAgentTools({ RISK, failure }) {
  return [
    {
      name: 'local_agent_list',
      title: '查看本机可用智能体',
      risk: RISK.safe,
      desc: '查看本机可用智能体（含 Codex、Antigravity、Gemini CLI、Claude Code 等）、当前 BOT 的工程任务和关联工作树。提供 codexProject 时仅查询该工作树的 Codex 历史和 Studio 当前运行。',
      params: LIST_SCHEMA,
      async run(args, deps, context) {
        if (typeof deps?.localAgentInvoke !== 'function') {
          throw failure('当前宿主未接通本机智能体探测服务。', 'LOCAL_AGENT_UNAVAILABLE');
        }
        if (Object.hasOwn(args || {}, 'codexProject')) {
          return deps.localAgentInvoke({ operation: 'codex-project-sessions', selection: args.codexProject }, context);
        }
        return deps.localAgentInvoke({ operation: 'list' }, context);
      }
    },
    {
      name: 'local_agent_run',
      title: '调用本机智能体协同执行',
      risk: RISK.confirm,
      desc: '调用本机智能体协同执行（Codex 使用 App Server，支持 ACP 的智能体优先使用 ACP，其余使用 CLI）。提供 projectTask 时选择明确 agentId，在当前 BOT 已负责的工程与授权目录中建立可追踪子任务；否则按原方式在 BOT 私有目录进行一次有界协作。',
      params: RUN_SCHEMA,
      async run(args, deps, context) {
        if (!args || typeof args !== 'object' || typeof args.prompt !== 'string' || !args.prompt.trim()) {
          throw failure('调用本机智能体需要提供非空 prompt。', 'LOCAL_AGENT_INVALID_ARGS');
        }
        if (typeof deps?.localAgentInvoke !== 'function') {
          throw failure('当前宿主未接通本机智能体执行服务。', 'LOCAL_AGENT_UNAVAILABLE');
        }
        return deps.localAgentInvoke({
          operation: args.projectTask ? 'project-run' : 'run',
          ...(args.projectTask ? { projectTask: args.projectTask } : {}),
          agentId: typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : 'auto',
          prompt: args.prompt.trim(),
          ...(args.openbotMcpEnabled !== undefined ? { openbotMcpEnabled: args.openbotMcpEnabled } : {}),
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {})
        }, context);
      }
    }
  ];
}

function withProjectAgentDelegation(invoke, {
  botId,
  getWorkspace,
  guard = () => {},
  delegationContext = null,
  getDelegationContext = null,
  delegationRegistry = null,
  worktreeLockRegistry = null,
  maxDepth = MAX_DELEGATION_DEPTH,
} = {}) {
  return async (request, context) => {
    if (!['list', 'project-run', 'codex-project-sessions'].includes(request?.operation)) return invoke(request, context);
    await guard();
    const scope = { spaceId: 'personal', scopeRevision: 0 };
    if (request.operation === 'codex-project-sessions') {
      const workspace = await getWorkspace();
      await guard();
      const owner = workspace.botReference(scope.spaceId, botId);
      const check = async () => {
        await guard();
        if (context?.signal?.aborted) throw fail('ABORTED', '已停止读取 Codex 会话。');
      };
      return readCodexProjectAdvice({ workspace, scope, owner, selection: request.selection, guard: check });
    }
    if (request.operation === 'list') {
      const listing = await invoke(request, context);
      await guard();
      let workspace, state, owner, profile;
      try {
        workspace = await getWorkspace();
        await guard();
        owner = workspace.botReference(scope.spaceId, botId);
        workspace.botId(scope.spaceId, owner);
        state = workspace.state(scope);
        profile = await workspace.detail({ ...scope, ref: owner });
        await guard();
      } catch (_) {
        await guard();
        return listing;
      }
      const projects = new Map(state.projects.map(project => [project.id, project]));
      const directories = new Map(state.roots.filter(root => root.hostId === 'local' && root.status === 'online').map(root => [root.id, root]));
      const projectTasks = state.tasks.filter(task => task.ownerBotRef?.id === owner.id && projects.has(task.primaryProjectId) && !task.archivedAt && !task.deletedAt)
        .slice(0, 24).map(task => {
          const project = projects.get(task.primaryProjectId);
          return { taskId: task.id, projectId: project.id, project: project.name, goal: task.goal,
            folders: workspace.projectRoots(scope.spaceId, project.id).map(rootId => directories.get(rootId)).filter(Boolean)
              .map(root => ({ rootId: root.id, name: root.name })) };
        });
      const linked = profile.profileRootLinks || [];
      const codexProjectRoots = linked.filter(link => projects.has(link.projectId) && directories.has(link.rootId))
        .slice(0, 24).map(link => ({
          projectId: link.projectId, rootId: link.rootId, project: projects.get(link.projectId).name, name: link.label
        }));
      const { agents: listedAgents, ...listingHead } = listing || {};
      return {
        ...listingHead,
        projectTasks,
        ...(codexProjectRoots.length ? { codexProjectRoots } : {}),
        ...(listedAgents !== undefined ? { agents: listedAgents } : {})
      };
    }
    const workspace = await getWorkspace();
    await guard();
    const owner = workspace.botReference(scope.spaceId, botId);
    workspace.botId(scope.spaceId, owner);
    const { taskId, rootId, requestId } = request.projectTask || {};
    const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
    if (![taskId, rootId, requestId, request.agentId].every(validId) || !agents.getSpec(request.agentId) ||
        typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 24000) {
      throw fail('LOCAL_AGENT_PROJECT_ARGS', '请选择可用的本机 Agent、工程任务、绑定目录和稳定请求 ID');
    }
    const task = workspace.read(scope.spaceId, 'WorkTask', taskId);
    if (task.ownerBotRef?.id !== owner.id || !task.primaryProjectId || task.archivedAt || task.deletedAt) {
      throw fail('LOCAL_AGENT_PROJECT_SCOPE', '当前 BOT 未被授权负责该工程任务');
    }
    const activeCtx = resolveCallerDelegationContext({
      context,
      delegationContext,
      getDelegationContext,
      delegationRegistry,
      botId,
    });
    const operationId = 'local-agent-project:' + crypto.createHash('sha256').update(JSON.stringify([botId, requestId])).digest('hex').slice(0, 40);
    const root = workspace.root(scope.spaceId, rootId);
    const realCwd = fs.realpathSync(root.path);
    const predictedThreadId = 'thread_' + sha([operationId + ':thread']).slice(0, 40);
    const existingOp = workspace.repository.getOperation({ spaceId: scope.spaceId, operationId });
    const lockRegistry = worktreeLockRegistry || workspace.worktreeLockRegistry;
    let nextDelegationContext = {
      ...activeCtx,
      chain: activeCtx.chain,
    };
    let reservationLease = null;
    try {
      if (!existingOp) {
        const nextChain = assertCanDelegate({
          chain: activeCtx.chain,
          targetNode: { kind: 'session', id: predictedThreadId, adapterId: request.agentId, rootId, cwd: realCwd },
          maxDepth,
        });
        if (lockRegistry) {
          reservationLease = lockRegistry.acquire({
            realCwd,
            rootId,
            ownerKind: 'local-agent-project-prepare',
            ownerId: operationId,
            threadId: predictedThreadId,
            readOnly: false,
          });
        }
        nextDelegationContext = {
          ...activeCtx,
          chain: nextChain,
          depth: nextChain.length,
          rootId,
          cwd: realCwd,
          originBotId: botId,
          originAdapterId: request.agentId,
          parentThreadRef: activeCtx.parentThreadId
            ? { kind: 'thread', id: activeCtx.parentThreadId, spaceId: activeCtx.spaceId || 'personal' }
            : { kind: 'bot', id: botId },
        };
      }
      const explicitMcp = request.openbotMcpEnabled !== undefined
        ? request.openbotMcpEnabled
        : request.projectTask?.openbotMcpEnabled;
      if (explicitMcp !== undefined && typeof explicitMcp !== 'boolean') {
        throw fail('LOCAL_AGENT_PROJECT_ARGS', 'openbotMcpEnabled 必须是布尔值');
      }
      await guard();
      const child = workspace.command({ ...scope, action: 'delegateTask', operationId, taskId,
        rootId, goal: request.prompt, executionChoice: 'agent:' + request.agentId,
        ...(explicitMcp !== undefined ? { openbotMcpEnabled: explicitMcp } : {}) },
      { delegationContext: nextDelegationContext, autoOpenbotMcp: explicitMcp === undefined });
      await guard();
      const result = await workspace.command({ ...scope, action: 'sendThread', operationId: operationId + ':send',
        threadId: child.thread.id, text: request.prompt }, { senderBotRef: owner, worktreeReservation: reservationLease });
      return { ok: true, operationId, projectId: task.primaryProjectId, taskId: child.entity.id,
        threadId: child.thread.id, returnThreadId: child.returnThreadId, runId: result.runId,
        status: result.status || 'submitted', duplicate: result.duplicate === true };
    } finally {
      try { reservationLease?.release(); } catch (_) {}
    }
  };
}

function summarizeCandidate(item) {
  return {
    id: item.id,
    name: item.name,
    vendor: item.vendor,
    installed: Boolean(item.installed),
    version: item.version || '',
    supportsAppServer: Boolean(item.transports?.appserver || item.id === 'codex'),
    supportsCli: Boolean(item.transports?.cli),
    supportsAcp: Boolean(item.transports?.acp),
    path: item.path || ''
  };
}

function createLocalAgentDependency({
  botId,
  cwdProvider,
  guard = () => {},
  signal,
  baseEnvProvider = () => process.env,
  detectAgentsImpl = agents.detectAgents,
  runAgentImpl = agents.runAgent,
  runCodexAppServerImpl = null,
  onPermission = undefined,
  getSpecImpl = agents.getSpec,
  delegationContext = null,
  getDelegationContext = null,
  delegationRegistry = null,
  worktreeLockRegistry = null,
  maxDepth = MAX_DELEGATION_DEPTH,
  openbotMcpEnabled = false,
  openbotMcpServerPath = null,
  userDataDir = null,
} = {}) {
  const hasCodexAppServer = typeof runCodexAppServerImpl === 'function';
  const resolveCwd = () => {
    const dir = typeof cwdProvider === 'function' ? cwdProvider(botId) : process.cwd();
    if (!dir || typeof dir !== 'string' || !fs.existsSync(dir)) return process.cwd();
    return dir;
  };

  return async function localAgentInvoke(req = {}, context = {}) {
    guard();
    const signals = [signal, context.signal].filter(Boolean);
    const runSignal = signals.length ? AbortSignal.any(signals) : undefined;
    if (runSignal?.aborted) throw fail('ABORTED', '本机智能体调用已停止');

    const op = req.operation || 'list';
    const rawEnv = typeof baseEnvProvider === 'function' ? baseEnvProvider() : process.env;
    const cleanEnv = sanitizedEnv(rawEnv || process.env);
    const detected = await detectAgentsImpl({ env: cleanEnv, pathEnv: cleanEnv.PATH || '', probeVersion: op === 'list' });
    guard();

    if (op === 'list') {
      const ordered = [...detected.filter(a => a.installed), ...detected.filter(a => !a.installed)];
      return {
        ok: true,
        agents: ordered.map(summarizeCandidate),
        usableCliAgentIds: ordered.filter(a => a.installed && a.transports?.cli).map(a => a.id),
        usableAgentIds: ordered.filter(a => a.installed && (a.transports?.appserver || a.transports?.acp || a.transports?.cli || a.id === 'codex')).map(a => a.id)
      };
    }

    if (op !== 'run') throw fail('LOCAL_AGENT_INVALID_OP', '不支持的本机智能体操作');
    const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : '';
    if (!prompt || prompt.length > 24000) throw fail('LOCAL_AGENT_INVALID_ARGS', '任务提示词不能为空或过长');
    const timeoutMs = Number.isSafeInteger(req.timeoutMs)
      ? Math.max(5000, Math.min(120000, req.timeoutMs))
      : 60000;

    const requested = typeof req.agentId === 'string' && req.agentId.trim() ? req.agentId.trim() : 'auto';
    let candidateIds = [];
    if (requested === 'auto') {
      const ready = detected.filter(a => {
        const spec = getSpecImpl(a.id);
        const t = resolveLocalAgentTransport(spec, a, hasCodexAppServer);
        return a.installed && t && (t === 'appserver' ? Boolean(spec?.appserver) : Boolean(a.transports?.[t]));
      });
      ready.sort((a, b) => {
        const ia = AUTO_ORDER.indexOf(a.id);
        const ib = AUTO_ORDER.indexOf(b.id);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });
      if (!ready.length) {
        throw fail('LOCAL_AGENT_NONE_INSTALLED', '本机未检测到支持协同调用的已安装智能体');
      }
      candidateIds = ready.slice(0, 3).map(a => a.id);
    } else {
      candidateIds = [requested];
    }

    const activeCtx = resolveCallerDelegationContext({
      context,
      delegationContext,
      getDelegationContext,
      delegationRegistry,
      botId,
    });
    const cwd = resolveCwd();
    const realCwd = fs.realpathSync(cwd);
    const lockLease = worktreeLockRegistry
      ? worktreeLockRegistry.acquire({
          realCwd,
          rootId: activeCtx.rootId || null,
          ownerKind: 'local-agent-run',
          ownerId: context?.callId || crypto.randomUUID(),
          threadId: activeCtx.parentThreadId || null,
          readOnly: false,
        })
      : null;

    let lastError = null;
    try {
      for (const targetId of candidateIds) {
        const spec = getSpecImpl(targetId);
        const info = detected.find(a => a.id === targetId);
        if (!spec || !info?.installed) {
          lastError = fail('LOCAL_AGENT_NOT_INSTALLED', `本机未安装或不可用智能体：${targetId}`);
          lastError.remediation = diagnoseAgentFailure({ error: lastError.message, errorCode: 'BOT_EXECUTOR_UNAVAILABLE', agentId: targetId });
          continue;
        }
        const transport = resolveLocalAgentTransport(spec, info, hasCodexAppServer);
        if (spec.id === 'codex' && transport !== 'appserver') {
          lastError = fail('CODEX_APPSERVER_REQUIRED', 'Codex 只通过官方 App Server 调用，本机未检测到可用的 Codex App Server');
          lastError.remediation = diagnoseAgentFailure({ error: lastError.message, errorCode: 'BOT_EXECUTOR_UNAVAILABLE', agentId: 'codex', transport: 'appserver' });
          continue;
        }
        if (!transport || !spec[transport] ||
            (transport === 'acp' && !info.transports?.acp) ||
            (transport === 'cli' && !info.transports?.cli)) {
          lastError = transport === 'acp'
            ? fail('LOCAL_AGENT_ACP_UNSUPPORTED', `这个 ${spec.name || targetId} 安装未声明 ACP 接入`)
            : fail('LOCAL_AGENT_CLI_UNSUPPORTED', `${spec.name || targetId} 当前仅声明 ACP，不支持单次命令行协同`);
          continue;
        }

        const localSessionId = `local-agent:${spec.id}:${context?.callId || crypto.randomUUID()}`;
        const targetNode = {
          kind: 'session',
          id: localSessionId,
          adapterId: spec.id,
          ...(activeCtx.rootId ? { rootId: activeCtx.rootId } : {}),
          cwd: realCwd,
        };
        let nextChain;
        try {
          nextChain = assertCanDelegate({ chain: activeCtx.chain, targetNode, maxDepth });
        } catch (guardErr) {
          if (guardErr.code === 'DELEGATION_DEPTH_EXCEEDED' || requested !== 'auto') {
            throw guardErr;
          }
          lastError = guardErr;
          continue;
        }

        const processOwner = agents.createProcessOwner();
        const attemptTimeout = requested === 'auto' && candidateIds.length > 1
          ? Math.min(timeoutMs, 30000)
          : timeoutMs;
        const childCtx = {
          ...activeCtx,
          chain: nextChain,
          depth: nextChain.length,
          cwd: realCwd,
          originBotId: botId,
          originAdapterId: spec.id,
        };
        let mcpLease = null;
        try {
          if (openbotMcpEnabled && delegationRegistry && openbotMcpServerPath && userDataDir) {
            mcpLease = createOpenBotMcpLease({
              delegationRegistry,
              spaceId: activeCtx.spaceId || 'personal',
              thread: { id: activeCtx.parentThreadId || localSessionId, rootId: activeCtx.rootId || null, delegationChain: nextChain },
              bot: { id: botId },
              runId: activeCtx.parentRunId || context?.callId || localSessionId,
              cwd: realCwd,
              descriptor: { adapterId: spec.id },
              chain: nextChain,
              userDataDir,
              mcpBinPath: openbotMcpServerPath,
            });
          }
          const runner = transport === 'appserver' ? runCodexAppServerImpl : runAgentImpl;
          const out = await runWithDelegationContext(childCtx, () => runner({
            spec,
            transport,
            prompt,
            cwd,
            timeoutMs: attemptTimeout,
            signal: runSignal,
            env: cleanEnv,
            pathEnv: cleanEnv.PATH || '',
            processOwner,
            ...(transport === 'acp' && typeof onPermission === 'function' ? { onPermission } : {}),
            ...(mcpLease ? { mcpServers: mcpLease.mcpServers } : {}),
            beforeExecute: () => { guard(); }
          }));
          const trimmedText = String(out?.text || '').trim();
          if (!trimmedText) {
            throw fail('LOCAL_AGENT_EMPTY_OUTPUT', `${spec.name || targetId} 未返回有效文本`);
          }
          return {
            ok: true,
            agentId: spec.id,
            agentName: spec.name,
            model: out?.model || `${spec.name} · ${transport.toUpperCase()}`,
            transport: out?.transport || transport,
            cwd,
            delegationChain: nextChain,
            text: trimmedText
          };
        } catch (error) {
          await agents.stopOwnedProcesses(processOwner, { graceMs: 250 }).catch(() => {});
          const diag = error?.remediation || diagnoseAgentFailure({
            error: error?.message || '',
            errorCode: error?.code || '',
            agentId: spec.id,
            transport
          });
          let errCode = error?.code || '';
          if (!errCode) {
            if (diag.category === 'auth_401') errCode = 'AGENT_AUTH_REQUIRED';
            else if (diag.category === 'model_invalid') errCode = 'AGENT_MODEL_INVALID';
            else if (diag.category === 'binary_missing') errCode = 'BOT_EXECUTOR_UNAVAILABLE';
            else errCode = 'LOCAL_AGENT_RUN_FAILED';
          }
          const err = new Error(error?.message || '本机智能体执行失败');
          err.code = errCode;
          err.remediation = diag;
          err.agentId = spec.id;
          err.transport = transport;
          lastError = err;
          if (runSignal?.aborted || error?.code === 'ABORTED') throw err;
        } finally {
          mcpLease?.close();
        }
      }
      throw lastError || fail('LOCAL_AGENT_RUN_FAILED', '本机智能体执行失败');
    } finally {
      lockLease?.release();
    }
  };
}

module.exports = {
  LOCAL_AGENT_TOOL_NAMES,
  createLocalAgentTools,
  withProjectAgentDelegation,
  createLocalAgentDependency,
  resolveLocalAgentTransport,
  sanitizedEnv
};
