'use strict';

// External channels share OpenBot's execution policy, never its private chat
// transcripts. This adapter deliberately exposes only bounded text delegation.
const path = require('path');
const crypto = require('crypto');
const context = require('./context');
const modelClient = require('./llm');
const agentDriver = require('./agent-driver');
const delegation = require('./delegation');
const { DesktopTools } = require('./desktop-tools');
const { TaskBoard, publicTask } = require('./tasks');
const { LocalExecutionHost } = require('./execution-hosts');
const { ToolHistory } = require('./tool-history');
const { cancelDelegatedTasks } = require('./organization');
const { readJson, writeJson, validBotId } = require('./persistence');
const { checkAbort } = require('./tools');

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const ALLOWED_TOOLS = ['bots_list', 'primary_get', 'tasks_dispatch', 'tasks_wait', 'tasks_list', 'tasks_cancel'];
const ACTIVE = new Set(['queued', 'running']);
const fail = (message, code) => { throw Object.assign(new Error(message), { code }); };

function isolatedBot(bot, messages = []) {
  return { ...bot, messages, summary: { text: '', upTo: 0 }, memory: { profile: '', journal: [] },
    files: [], skills: [], toolsEnabled: false };
}

function safeTask(task) {
  if (!task) return null;
  const value = publicTask(task);
  delete value.cwd;
  delete value.attach;
  return { ...value, conclusion: task.output ? String(task.output).slice(0, 1800) : '' };
}

class ExternalExecutor {
  constructor(options = {}) {
    if (!options.runtime || !options.runtime.home) fail('缺少 OpenBot 运行时', 'EXTERNAL_RUNTIME_REQUIRED');
    this.runtime = options.runtime;
    this.llm = options.llm || modelClient;
    this.runAgentTools = options.runAgentTools || agentDriver.runAgentTools;
    this.approve = options.approve;
    this.closed = false;
    this.active = new Map();
    this.file = path.join(this.runtime.home, 'external-worker-tasks.json');
    const loaded = readJson(this.file, { version: 1, tasks: [] }, value => value && value.version === 1 && Array.isArray(value.tasks));
    this.history = new ToolHistory(path.join(this.runtime.home, 'external-execution'));
    this.storageWarning = loaded.warning || this.history.warning;
    this.auditError = null;
    this.host = new LocalExecutionHost({ dir: this.runtime.home,
      existingHostIds: [...new Set([...loaded.value.tasks, ...this.history.data.runs].map(value => value.hostId).filter(Boolean))],
      runAgentTask: (opts, engine) => this.runAgentTools(opts, engine) });
    this.board = new TaskBoard({
      persist: tasks => writeJson(this.file, { version: 1, tasks }),
      notify: task => this.progress(task.parentRunId, { phase: 'delegating', taskId: task.id, status: task.status }),
      runner: (task, ctx) => this.runWorker(task, ctx)
    });
    this.board.load(loaded.value.tasks);
    this.tools = new DesktopTools({
      store: this.runtime.store, board: this.board, executionHost: this.host,
      nodeLocalExecution: true,
      getState: () => ({ ...this.runtime.state, bots: this.runtime.state.bots.map(bot => isolatedBot(bot)) }),
      prepareApiDispatch: (bot, request) => {
        if (request.mode !== 'text') fail('外部入口没有浏览器审批通道', 'EXTERNAL_BROWSER_NOT_SUPPORTED');
        const current = this.current(this.bot(bot.id));
        return delegation.planApiDispatch(bot, current.api, current.driver);
      }
    });
  }

  ready() {
    if (this.closed) fail('外部执行入口已关闭', 'EXTERNAL_EXECUTION_CLOSED');
    if (this.storageWarning || this.auditError) fail('外部执行记录需要恢复，未启动操作', 'EXTERNAL_STORAGE_UNAVAILABLE');
    this.host.requireCapability('agent-tools');
  }

  bot(id) {
    if (!validBotId(id)) fail('机器人 ID 无效', 'BOT_NOT_FOUND');
    const bot = this.runtime.state.bots.find(value => value.id === id);
    if (!bot) fail('找不到接入的机器人', 'BOT_NOT_FOUND');
    return bot;
  }

  current(bot) {
    if (bot.agent && bot.agent.id) fail('外部入口暂不执行 CLI 或 ACP Bot', 'EXTERNAL_AGENT_UNSUPPORTED');
    const effective = this.runtime.config.effective(bot.providerId);
    const api = { apiKey: effective.apiKey, baseUrl: effective.baseUrl,
      model: typeof bot.model === 'string' && bot.model.trim() || effective.model,
      providerId: bot.providerId || effective.profileId || '',
      ...(Number.isFinite(bot.temperature) ? { temperature: bot.temperature } : {}) };
    const driver = agentDriver.describeAgentDriver(bot.harness || undefined);
    const plan = delegation.planApiDispatch(bot, api, driver);
    return { api, driver, plan };
  }

  progress(id, event) {
    const callback = this.active.get(id)?.onProgress;
    if (typeof callback === 'function') {
      try { callback(event); } catch (_) {}
    }
  }

  record(event) {
    try { this.history.record(event); }
    catch (error) { this.auditError = error; }
  }

  cancelChildren(id) {
    return cancelDelegatedTasks(this.board, id, error => { this.auditError = error; });
  }

  dependencies(botId, run, guard) {
    const base = this.tools.depsFor(botId, new Map(), new Set());
    const owned = id => {
      guard();
      const task = this.board.get(id);
      if (!task || task.parentRunId !== run.id) fail('这个任务不属于当前外部会话', 'EXTERNAL_TASK_SCOPE_DENIED');
      return task;
    };
    return {
      listBots: () => {
        guard();
        return base.listBots().filter(bot => !(bot.agent && bot.agent.id));
      },
      getPrimary: () => { guard(); return base.getPrimary(); },
      dispatch: async (request, ctx) => {
        guard();
        if (!run.allowTextDelegation) fail('接入配置未允许文字委派', 'EXTERNAL_DELEGATION_DENIED');
        if (request.agentId || request.transport || request.mode && request.mode !== 'text') {
          fail('外部入口仅允许 API Bot 的文字任务', 'EXTERNAL_EXECUTOR_NOT_ALLOWED');
        }
        if (request.botId === botId) fail('不能把外部任务再次派给自己', 'EXTERNAL_SELF_DELEGATION_DENIED');
        this.current(this.bot(request.botId));
        // Finished worker rows may eventually be pruned by the shared board;
        // the live turn's authorization budget must not grow when that happens.
        if (run.dispatchCount >= 2) {
          fail('每次外部任务最多委派两个文字子任务', 'EXTERNAL_DELEGATION_LIMIT');
        }
        const dispatched = await base.dispatch({ ...request, mode: 'text' }, { ...ctx, runId: run.id });
        run.dispatchCount++;
        return safeTask(this.board.get(dispatched.id));
      },
      listTasks: request => {
        guard();
        return this.board.list(request.botId || '').filter(task => task.parentRunId === run.id)
          .slice(0, Math.min(Number(request.limit) || 10, 30)).map(safeTask);
      },
      waitTask: async (id, timeout, ctx) => {
        owned(id);
        await base.waitTask(id, timeout, ctx);
        return safeTask(owned(id));
      },
      cancelTask: id => { owned(id); const result = this.board.cancel(id); return result.ok ? { ok: true, task: safeTask(this.board.get(id)) } : result; }
    };
  }

  async runWorker(task, ctx) {
    const parent = this.active.get(task.parentRunId);
    if (!parent) fail('外部主任务已结束，未继续执行子任务', 'EXTERNAL_PARENT_ENDED');
    const guard = () => {
      checkAbort(ctx.signal); parent.guard();
      const current = this.current(this.bot(task.botId));
      delegation.resolveApiDispatch(task, this.bot(task.botId), current.api, current.driver);
    };
    guard();
    const current = this.current(this.bot(task.botId));
    const api = delegation.resolveApiDispatch(task, this.bot(task.botId), current.api, current.driver);
    this.history.begin({ id: task.id, botId: task.botId, model: api.model, hostId: task.hostId,
      engine: current.driver.id, engineVersion: current.driver.version, adapterVersion: current.driver.adapterVersion,
      taskId: task.id, parentRunId: task.parentRunId, dispatchApprovalId: task.dispatchApprovalId });
    try {
      const result = await delegation.runApiDispatch(task, ctx, { api, driver: current.driver,
        executionHost: this.host, llm: this.llm, beforeModel: guard });
      this.history.finish(task.id, { status: 'done', usage: result.usage, steps: result.steps });
      return result;
    } catch (error) {
      this.history.finish(task.id, { status: this.closed ? 'interrupted' : ctx.signal.aborted ? 'canceled' : 'failed', stop: error.code || 'EXTERNAL_WORKER_ERROR' });
      throw error;
    }
  }

  async execute(options = {}) {
    this.ready();
    if (typeof options.id !== 'string' || !ID.test(options.id)) fail('外部任务 ID 无效', 'EXTERNAL_BAD_REQUEST');
    if (!Array.isArray(options.messages) || options.messages.some(message => !message ||
      !['user', 'bot'].includes(message.role) || typeof message.text !== 'string')) {
      fail('外部会话格式无效', 'EXTERNAL_BAD_REQUEST');
    }
    if (this.active.has(options.id) || this.history.data.runs.some(run => run.id === options.id)) {
      fail('这次外部任务已经执行过，请读取原结果', 'EXTERNAL_RUN_EXISTS');
    }
    const bot = this.bot(options.botId);
    const current = this.current(bot);
    const primary = this.runtime.state.primaryBotId === bot.id;
    const toolsEnabled = primary && bot.toolsEnabled === true;
    const controller = new AbortController();
    const stop = () => { controller.abort(); if (!this.closed) this.cancelChildren(options.id); };
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });
    const guard = () => {
      this.ready(); checkAbort(controller.signal);
      const live = this.bot(bot.id), fresh = this.current(live);
      if (fresh.plan.apiExecution.fingerprint !== current.plan.apiExecution.fingerprint) {
        fail('Bot 的执行配置已改变，请核对后新建任务', 'EXTERNAL_CONFIG_CHANGED');
      }
      if (primary && this.runtime.state.primaryBotId !== bot.id) fail('主 Bot 已更换，本轮未转交或重跑', 'EXTERNAL_PRIMARY_CHANGED');
      if (toolsEnabled && live.toolsEnabled !== true) fail('主 Bot 工具权限已关闭', 'EXTERNAL_TOOLS_DISABLED');
    };
    const run = { id: options.id, botId: bot.id, controller, guard, dispatchCount: 0,
      onProgress: options.onProgress, allowTextDelegation: options.allowTextDelegation === true };
    this.active.set(run.id, run);
    try {
      guard();
      const isolated = isolatedBot(bot, options.messages.map(message => ({ role: message.role, text: message.text })));
      // Identity/persona remain useful; private local memory/files never cross
      // into an external principal's conversation by implicit context assembly.
      const assembled = context.assemble(isolated);
      const instructions = toolsEnabled
        ? '你是外部入口接入的 OpenBot 主 Bot。简单问题直接回答。只在必要时用 bots_list 选择现有 API Bot，'
          + '以 tasks_dispatch 委派最多两个文字任务，再用 tasks_wait 读取真实结果后汇总。'
          + '文字委派权限以工具返回为准；拒绝后不要重试。不能操作浏览器、文件、记忆、渠道或组织配置，不能执行 CLI，不能虚构完成。'
        : '本轮是外部会话，只有文字对话，没有工具。不能宣称已派单、操作网页或读写文件。';
      assembled.messages.unshift({ role: 'system', content: instructions });
      this.history.begin({ id: run.id, botId: bot.id, model: current.api.model, hostId: this.host.describe().id,
        engine: current.driver.id, engineVersion: current.driver.version, adapterVersion: current.driver.adapterVersion });
      this.progress(run.id, { phase: 'executing', status: 'running' });
      const result = await this.host.runAgentTask({ messages: assembled.messages,
        signal: controller.signal, maxSteps: toolsEnabled ? 8 : 1,
        allowedTools: toolsEnabled ? ALLOWED_TOOLS : [],
        deps: toolsEnabled ? this.dependencies(bot.id, run, guard) : {},
        beforeModel: guard,
        context: { botId: bot.id, runId: run.id },
        callModel: request => { guard(); return this.llm.chatOnce({ ...current.api, ...request, maxTokens: 2048 }); },
        approve: async request => {
          guard();
          const dispatch = request.name === 'tasks_dispatch' && run.allowTextDelegation &&
            !request.args.agentId && (!request.args.mode || request.args.mode === 'text');
          const cancel = request.name === 'tasks_cancel' && run.allowTextDelegation &&
            this.board.get(request.args.taskId)?.parentRunId === run.id;
          if (!dispatch && !cancel) return { ok: false, reason: '接入配置未授权此操作' };
          const decision = typeof this.approve === 'function' ? await this.approve({ ...request, runId: run.id,
            botId: bot.id, origin: options.origin }) : true;
          guard();
          if (decision !== true && !(decision && decision.ok === true)) return { ok: false, reason: '授权未通过' };
          return { ok: true, approvalId: 'external_approval_' + crypto.randomUUID() };
        },
        onEvent: event => {
          this.record({ ...event, runId: run.id, botId: bot.id });
          if (event.type === 'call') this.progress(run.id, { phase: event.name === 'tasks_wait' ? 'summarizing' : 'delegating', status: 'running' });
        }
      }, current.driver.id);
      guard();
      if (result.stop !== 'done' || !String(result.text || '').trim()) fail('本轮未形成完整答复，请读取记录后再决定下一步', 'EXTERNAL_TURN_INCOMPLETE');
      if (this.board.tasks.some(task => task.parentRunId === run.id && ACTIVE.has(task.status))) {
        fail('主 Bot 未读回仍在执行的子任务，已停止剩余任务', 'EXTERNAL_DELEGATION_INCOMPLETE');
      }
      this.history.finish(run.id, { status: 'done', usage: result.usage, steps: result.steps });
      return { text: result.text.trim(), stop: result.stop, usage: result.usage || null };
    } catch (error) {
      try { this.history.finish(run.id, { status: this.closed ? 'interrupted' : controller.signal.aborted ? 'canceled' : 'failed', stop: error.code || 'EXTERNAL_EXECUTION_ERROR' }); }
      catch (persistError) { this.auditError = persistError; }
      throw error;
    } finally {
      if (!this.closed) this.cancelChildren(run.id);
      options.signal?.removeEventListener('abort', stop);
      this.active.delete(run.id);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.board.close();
    for (const run of this.active.values()) run.controller.abort();
  }
}

module.exports = { ExternalExecutor };
