'use strict';
// M14 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：执行器工具路由——执行中的模型可自主调用工作区适应能力。
// 对齐上游 start_task/send_message 的工具路由模式（AgentTasks.handleTool），兼作 RSI-Bot v0.2
// 接线（验收条件："真实模型在授权任务内自行调用适应工具"）。
// 纪律：① 调用者身份绑定当前运行（发件/提案身份=当前会话归属 BOT，不接受调用方自报身份）；
// ② 幂等键 = runId+callId+工具名（重放安全）；③ 仅活动运行可调用；④ 未登记的能力不可调用。

function fail(code, message) { throw Object.assign(new Error(message), { code }); }

const TOOL_LIST = Object.freeze([
  Object.freeze({ name: 'start_task', description: '为当前工程自建一条任务会话；brief 作为首条消息由你署名发出并自动开始执行', input: Object.freeze({ title: 'string', brief: 'string', taskId: 'string?' }) }),
  Object.freeze({ name: 'send_message', description: '向另一个 BOT 发消息（发件身份固定为当前会话归属 BOT）；expectsReply=true 时对方会话运行结束后自动唤醒回复', input: Object.freeze({ toBotRef: 'BotInstanceRef', text: 'string', expectsReply: 'boolean?', threadId: 'string?', replyToMessageId: 'string?' }) }),
  Object.freeze({ name: 'update_thread_execution', description: '批量调优其他会话的执行配置（变更挂起，下次执行生效；部分失败容忍）', input: Object.freeze({ items: 'Array<{threadId,executionChoice}>' }) }),
  Object.freeze({ name: 'propose_memory', description: '提议一条记忆；挂起等待审查，批准后才进入上下文并通知参与会话', input: Object.freeze({ text: 'string', origin: 'string?' }) }),
  Object.freeze({ name: 'await_event', description: '登记等待：本会话运行结算后按给定说明自动续办（可被任何 BOT 列出/关闭）', input: Object.freeze({ text: 'string', reason: 'string?' }) })
]);
const TOOL_NAMES = new Set(TOOL_LIST.map(tool => tool.name));

function buildExecutorTools(service, runtime) {
  const { spaceId, threadId, runId } = runtime;
  // scopeRevision 在 runtime.input（start 的入参）里，不在 runtime 顶层。
  const scopeRevision = runtime.input?.scopeRevision ?? 1;

  function active() {
    if (service.closed || service.active.get(runId) !== runtime) fail('UW_TOOL_RUN_INACTIVE', '工具调用已不属于活动运行');
  }
  function actorRef() {
    // 身份来自当前会话归属，绝不信调用方自报（防冒充）。
    const thread = service.thread(spaceId, threadId);
    const ref = thread.participatingBotRef || thread.botRef;
    if (!ref || /^threadexec_[a-f0-9]{40}$/.test(String(ref.id || ''))) fail('UW_TOOL_ACTOR_UNAVAILABLE', '当前会话没有可代表调用的 BOT 实例');
    return ref;
  }
  function call(action, operationId, input, attribution) {
    return service.command({ spaceId, scopeRevision, action, operationId, ...input }, attribution);
  }

  function handle(name, args = {}, context = {}) {
    if (!TOOL_NAMES.has(name)) fail('UW_TOOL_UNKNOWN', '未登记的工具：' + String(name));
    if (!args || typeof args !== 'object' || Array.isArray(args)) fail('UW_INVALID_INPUT', '工具参数必须是对象');
    active();
    const operationId = 'tool:' + runId + ':' + String(context.callId || 'anon') + ':' + name;
    switch (name) {
      case 'start_task': {
        const thread = service.thread(spaceId, threadId);
        if (!thread.primaryProjectId) fail('UW_INVALID_INPUT', 'start_task 仅在工程会话中可用');
        if (typeof args.brief !== 'string' || !args.brief.trim()) fail('UW_INVALID_INPUT', 'start_task 需要 brief');
        const activeChain = typeof service.activeDelegationChain === 'function'
          ? service.activeDelegationChain(spaceId, thread, { descriptor: runtime.descriptor, rootId: runtime.root?.id || thread.rootId || null })
          : null;
        const delegationContext = activeChain ? {
          spaceId,
          chain: activeChain,
          parentThreadId: thread.id,
          parentThreadRef: { kind: 'thread', id: thread.id, spaceId },
          parentRunId: runId,
          rootId: runtime.root?.id || thread.rootId || null,
          cwd: runtime.cwd || null,
        } : undefined;
        const created = call('botStartThread', operationId, {
          botRef: actorRef(), primaryProjectId: thread.primaryProjectId,
          title: typeof args.title === 'string' && args.title.trim() ? args.title : 'BOT 自建任务',
          ...(args.taskId ? { taskId: String(args.taskId) } : {})
        }, delegationContext ? { delegationContext } : undefined);
        // brief 作为首条消息署名发出并排队执行（对齐上游：brief 由发起 agent 自己发出）。
        const started = call('sendThread', operationId + ':brief', { threadId: created.entity.id, text: args.brief }, { senderBotRef: actorRef() });
        return { tool: name, thread: created.entity, runId: started.runId, duplicate: started.duplicate === true };
      }
      case 'send_message': {
        if (typeof args.text !== 'string' || !args.text.trim()) fail('UW_INVALID_INPUT', 'send_message 需要 text');
        const sent = call('sendBotMessage', operationId, {
          fromBotRef: actorRef(), toBotRef: args.toBotRef, text: args.text,
          expectsReply: args.expectsReply === true,
          ...(args.threadId ? { threadId: String(args.threadId) } : {}),
          ...(args.replyToMessageId ? { replyToMessageId: String(args.replyToMessageId) } : {})
        }, { senderRunId: runId });
        return { tool: name, message: sent.entity, threadId: sent.threadId || null };
      }
      case 'update_thread_execution': {
        const updated = call('updateThreadExecutions', operationId, { items: Array.isArray(args.items) ? args.items : [] });
        return { tool: name, results: updated.results };
      }
      case 'propose_memory': {
        if (typeof args.text !== 'string' || !args.text.trim()) fail('UW_INVALID_INPUT', 'propose_memory 需要 text');
        const proposal = call('proposeBotMemory', operationId, { botRef: actorRef(), text: args.text, origin: 'executor-tool' });
        return { tool: name, proposal: proposal.entity, status: proposal.entity.status };
      }
      case 'await_event': {
        if (typeof args.text !== 'string' || !args.text.trim()) fail('UW_INVALID_INPUT', 'await_event 需要 text');
        const armed = call('scheduleThreadContinuation', operationId, { threadId, text: args.text, reason: String(args.reason || 'executor-tool') });
        return { tool: name, thread: armed.entity, armed: true };
      }
      default: fail('UW_TOOL_UNKNOWN', '未登记的工具');
    }
  }

  return { list: TOOL_LIST, handle };
}

module.exports = { buildExecutorTools, TOOL_LIST };
