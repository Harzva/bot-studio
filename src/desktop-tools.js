'use strict';
const { assertExecutorSettingsPatch } = require('./executor-state');
const { executorBindingFromBot, assertFixedExecutorSelection } = require('./executor-catalog');

const crypto = require('crypto');
const { readPersonalMemory, applyPersonalMemory, personalMemoryRevision, protectPersonalMemoryOutput } = require('./personal-memory');
const { blocked: memoryOutputBlocked } = require('./memory-output-guard');
const agents = require('./agents');
const tasks = require('./tasks');
const { validBotId } = require('./persistence');
const { effectiveBotPermissions, revisionOf, nextPermissionRevision, parseProjectScope, extractProjectScopeInput } = require('./bot-permissions');

function normalizePrimary(state) {
  const bots = state.bots || [];
  if (!bots.some(b => b.id === state.primaryBotId)) state.primaryBotId = bots[0] ? bots[0].id : null;
  return state;
}
function fail(message, code = 'TOOL_ERROR') { const e = new Error(message); e.code = code; throw e; }
function check(signal) { if (signal && signal.aborted) fail('已取消', 'ABORTED'); }
const executionTarget = value => Object.fromEntries(['hostId', 'screenDriverId']
  .filter(key => value && value[key] !== undefined).map(key => [key, value[key]]));
function unwrap(result) {
  if (result && result.ok === false) {
    const error = new Error(result.message || '操作失败'); error.code = result.code || 'TOOL_ERROR';
    if (result.actionApplied) error.actionApplied = true;
    if (result.actionOutcome) error.actionOutcome = result.actionOutcome;
    if (result.requiresObservation) error.requiresObservation = true;
    throw error;
  }
  return result;
}
function modelBotProjection(bot) {
  // Bot configuration tools retain the compatibility memory view. Native
  // versions, tombstones and output-fence metadata belong to their host API,
  // never to a general configuration response sent to the model.
  const { profile, journal } = readPersonalMemory(bot.memory, bot.id);
  return { ...bot, memory: { profile, journal } };
}

class DesktopTools {
  constructor(options) { Object.assign(this, options); }
  guardMemoryOutput(botId, text) {
    try {
      if (!validBotId(botId) || typeof this.store?.load !== 'function') throw new Error('Unavailable memory owner.');
      const current = this.store.load(), bot = current?.bots?.find(item => item.id === botId);
      if (!bot) throw new Error('Unavailable memory owner.');
      return protectPersonalMemoryOutput(bot.memory, botId, text);
    } catch (_) {
      // No raw storage/parser/error text may become a fallback model answer.
      return memoryOutputBlocked('MEMORY_OUTPUT_GUARD_UNAVAILABLE');
    }
  }
  bot(id) {
    if (!validBotId(id)) fail('机器人 ID 无效', 'BAD_ARGS');
    const b = this.getState().bots.find(b => b.id === id);
    if (!b) fail('找不到这个机器人', 'NOT_FOUND');
    return b;
  }
  normalizeScope(raw) {
    const parsed = parseProjectScope(raw);
    if (parsed.kind === 'invalid') fail('项目作用域无效', 'SCOPE_DENIED');
    if (parsed.kind === 'unscoped') return null;
    return {
      primaryProjectId: parsed.projectScope.scopedProjectId,
      ...(parsed.projectScope.boundRootPath ? { boundRootPath: parsed.projectScope.boundRootPath } : {})
    };
  }
  recordDenied(botId, name, code, args, ctx) {
    try {
      this.toolHistory?.record({
        runId: (ctx && typeof ctx.runId === 'string' && ctx.runId) || 'scoped-audit',
        botId,
        type: 'denied',
        name,
        decision: 'denied',
        code,
        ok: false,
        ...(args !== undefined ? { args } : {})
      });
    } catch (_) {}
  }
  assertScope(runnerId, targetId, scope = null) {
    this.bot(runnerId); this.bot(targetId);
    let normalizedScope;
    try {
      normalizedScope = this.normalizeScope(scope);
    } catch (error) {
      if (validBotId(runnerId)) {
        this.recordDenied(runnerId, 'assert_scope', 'SCOPE_DENIED', { targetId, invalidProjectScope: true });
      }
      throw error;
    }
    if (runnerId !== targetId && !effectiveBotPermissions(this.getState(), runnerId, normalizedScope).manageBots) {
      this.recordDenied(runnerId, 'assert_scope', 'SCOPE_DENIED', { targetId, ...(normalizedScope ? { primaryProjectId: normalizedScope.primaryProjectId } : {}) });
      fail('只有当前主 Bot 可以访问其他 Bot 的工作屏幕', 'SCOPE_DENIED');
    }
  }
  save() {
    this.notificationWarning = '';
    const state = normalizePrimary(this.getState());
    unwrap(this.store.save(state));
    // The write already committed. A failed UI notification cannot roll it
    // back or turn a committed permission change into a retryable failure.
    try { if (typeof this.changed === 'function') this.changed(state); }
    catch (_) { this.notificationWarning = '配置已保存，但界面通知未送达；请刷新后核查，不要重复执行。'; }
    return state;
  }
  setPrimary(id) {
    this.bot(id); const state = this.getState(); const previous = state.primaryBotId;
    state.primaryBotId = id;
    try { this.save(); } catch (e) { state.primaryBotId = previous; throw e; }
    if (previous !== id && this.primaryChanged) this.primaryChanged(previous, id);
    return { ok: true, primaryBotId: id };
  }
  async dispatch(req, ctx = {}, delegatorId) {
    req = structuredClone(req);
    ctx = Object.freeze({ ...ctx });
    check(ctx.signal);
    const bot = this.bot(req.botId);
    require('./agent-workspace-binding').assertWorkspaceDispatch(bot, req);
    // Only the executing dependency supplies this identity, never tool input.
    const delegator = delegatorId === undefined ? null : this.bot(delegatorId);
    const supervised = typeof this.validateSupervisionDispatch==='function' && this.validateSupervisionDispatch(ctx.supervisionPermit, req, ctx, delegatorId);
    if (ctx.supervisionDispatchId && !supervised) fail('监督派单缺少宿主授权能力','SUPERVISION_SCOPE_DENIED');
    let dispatchScope;
    try {
      dispatchScope = this.normalizeScope(extractProjectScopeInput(ctx));
    } catch (error) {
      this.recordDenied(delegator?.id || req.botId, 'tasks_dispatch', 'SCOPE_DENIED', { botId: req.botId, invalidProjectScope: true }, ctx);
      throw error;
    }
    if (delegator && !supervised && !effectiveBotPermissions(this.getState(), delegator.id, dispatchScope).manageBots) {
      this.recordDenied(delegator.id, 'tasks_dispatch', 'SCOPE_DENIED', { botId: req.botId, ...(dispatchScope ? { primaryProjectId: dispatchScope.primaryProjectId } : {}) }, ctx);
      fail('只有当前主 Bot 可以派发组织任务', 'SCOPE_DENIED');
    }
    const instruction = String(req.instruction || '').trim();
    if (!instruction) fail('先说清要它做什么');
    const mode = req.mode === undefined ? 'text' : req.mode;
    if (!['text', 'browser', 'desktop', 'cua'].includes(mode)) fail('派单模式无效', 'BAD_ARGS');
    if (req.cuaAction !== undefined && mode !== 'cua') fail('原生应用操作必须使用 CUA 模式', 'BAD_ARGS');
    if (mode === 'cua' && (this.nodeLocalExecution || bot.executionLocation !== 'node' || !delegator || supervised))
      fail('CUA 派单须由主 Bot 发往明确绑定的 Mac 节点', 'CUA_TARGET_REQUIRED');
    // A Node-owned runtime executes its own Bots locally; this marker only
    // selects the remote proxy when the caller is the desktop runtime.
    if (!this.nodeLocalExecution && bot.executionLocation === 'node') {
      if (typeof this.remoteDispatch !== 'function') fail('执行节点尚未连接', 'REMOTE_DISCONNECTED');
      return this.remoteDispatch(bot, req, ctx, delegator);
    }
    if (this.botServiceAdmission && !this.nodeLocalExecution) {
      return require('./bot-service-organization-admission').admitOrganizationTask({
        desktop: this, config: this.botServiceAdmission, request: req, context: ctx, delegatorId, supervised });
    }
    const task = this.prepareDispatch(req, ctx, delegatorId, { supervised, preview: false });
    this.board.enqueue(task);
    if (typeof this.onTaskDispatched === 'function') {
      try { await this.onTaskDispatched(task, { delegatorId, supervised, ctx }); } catch (_) {}
    }
    return tasks.publicTask(task);
  }
  prepareDispatch(req, ctx, delegatorId, { supervised, taskId, preview } = {}) {
    check(ctx.signal);
    const bot = this.bot(req.botId), delegator = delegatorId === undefined ? null : this.bot(delegatorId);
    require('./agent-workspace-binding').assertWorkspaceDispatch(bot, req);
    const instruction = String(req.instruction || '').trim();
    if (!instruction || instruction.length > tasks.LIMITS.maxInstruction) fail('Invalid task instruction', 'BAD_ARGS');
    const mode = req.mode === undefined ? 'text' : req.mode;
    if (!['text', 'browser', 'desktop'].includes(mode)) fail('Invalid task mode', 'BAD_ARGS');
    const binding = typeof this.getExecutorBinding === 'function' ? this.getExecutorBinding(bot.id) : executorBindingFromBot(bot);
    if (binding && typeof binding.then === 'function') fail('执行器绑定解析必须同步完成', 'EXECUTOR_BINDING_INVALID');
    const selected = {};
    if (req.agentId !== undefined) assertFixedExecutorSelection(binding, { executorId: 'agent:' + req.agentId });
    if (req.executorId !== undefined) selected.executorId = req.executorId;
    if (req.transport !== undefined) selected.transport = req.transport === 'api' && !binding?.transport ? null : req.transport;
    for (const key of ['codexHomeId', 'codexHomeIdentity', 'connectionId', 'connectionRevision']) {
      if (Object.hasOwn(req, key)) selected[key] = req[key];
    }
    assertFixedExecutorSelection(binding, selected);
    if (req.model !== undefined && req.model !== binding.model) fail('派单模型与当前绑定不一致', 'EXECUTOR_FIXED_BINDING');
    const agentId = binding.executorId.startsWith('agent:') ? binding.executorId.slice(6) : '';
    let execution;
    if (agentId) {
      if (mode !== 'text') fail('屏幕派单需要已开启工具的API Bot，不能改用本机执行器', 'BROWSER_TASK_NOT_SUPPORTED');
      const spec = agents.getSpec(agentId);
      if (!spec) fail('请先给机器人绑定已安装的本机执行器');
      const transport = binding.transport;
      if (!spec[transport]) fail('这个执行器没有当前绑定的传输方式', 'EXECUTOR_BINDING_INVALID');
      execution = { agentId: spec.id, agentName: spec.name,
        model: binding.model, transport };
    } else {
      if (binding.executorId.startsWith('agui:')) fail('外部执行器不能从这个派单入口执行', 'AGUI_TASK_UNSUPPORTED');
      if (typeof this.prepareApiDispatch !== 'function') fail('请先给机器人配置API模型或绑定本机执行器');
      execution = this.prepareApiDispatch(bot, { ...req, mode });
      if (!execution || execution.transport !== 'api' || execution.executorKind !== 'api') fail('API派单配置无效', 'INVALID_API_TASK');
      if (execution.apiExecution?.harness !== binding.executorId || (binding.model && execution.model !== binding.model)) fail('派单执行器与当前绑定不一致', 'EXECUTOR_BINDING_CHANGED');
      if ((execution.apiExecution && execution.apiExecution.version >= 2 ? execution.apiExecution.mode : 'text') !== mode) fail('API派单模式不匹配', 'INVALID_API_TASK');
    }
    if (this.executionHost) {
      this.executionHost.requireCapability(execution.transport === 'api' ? 'agent-tools' : 'native-agent', executionTarget(req));
      if (req.screenDriverId !== undefined || req.screenId !== undefined) fail('派单执行器没有绑定Bot Studio浏览器屏幕', 'EXECUTION_TARGET_MISMATCH');
      if (mode !== 'text') this.executionHost.requireCapability(mode === 'desktop' ? 'desktop-screen' : 'browser-screen', executionTarget(execution));
    }
    check(ctx.signal);
    const task = tasks.newTask({ ...(taskId ? { id: taskId } : ctx.supervisionDispatchId ? { id: ctx.supervisionDispatchId } : {}), botId: bot.id, botName: bot.name, ...execution,
      title: req.title, instruction, cwd: preview ? this.store.workDir(bot.id) : this.store.ensureWork(bot.id), timeoutMs: tasks.LIMITS.timeoutMs, attach: [],
      ...(this.executionHost ? { hostId: this.executionHost.describe().id } : {}),
      ...(delegator ? { dispatchSource: 'bot', delegatorBotId: delegator.id, delegatorBotName: delegator.name || '' } : {}),
      parentRunId: ctx.runId, parentTaskId: ctx.actionTaskId || ctx.taskId, dispatchApprovalId: ctx.approvalId });
    if(supervised)task.supervisionMissionId=ctx.taskId;
    task.runId = task.id;
    if (!supervised) task.personalMemoryRevision = personalMemoryRevision(bot.memory, bot.id);
    task.prompt = supervised ? tasks.composeSupervisionPrompt(task) : tasks.composeDispatchPrompt({ bot, task, files: [] });
    if (mode !== 'text' && this.beforeBrowserEnqueue !== undefined) {
      if (typeof this.beforeBrowserEnqueue !== 'function') fail('浏览器派单前检查无效', 'BAD_EXECUTION_GUARD');
      const checked = this.beforeBrowserEnqueue(task, ctx);
      if (checked && typeof checked.then === 'function') fail('浏览器派单前检查必须同步', 'BAD_EXECUTION_GUARD');
    }
    return task;
  }
  async waitTask(id, timeoutMs, signal) {
    const deadline = Date.now() + Math.min(Math.max(Number(timeoutMs) || 15000, 1), 30000);
    for (;;) {
      check(signal);
      const t = this.board.get(id);
      if (!t) fail('找不到这个任务');
      if (['done', 'failed', 'canceled', 'interrupted'].includes(t.status) || Date.now() >= deadline) return { ...tasks.publicTask(t), conclusion: t.output ? tasks.pickConclusion(t.output, 1800) : '' };
      await new Promise((resolve, reject) => {
        const stop = () => { clearTimeout(timer); reject(Object.assign(new Error('已取消'), { code: 'ABORTED' })); };
        const timer = setTimeout(() => { if (signal) signal.removeEventListener('abort', stop); resolve(); }, 150);
        if (signal) { signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop(); }
      });
    }
  }
  depsFor(runnerId, observations, touched, options = {}) {
    const self = this;
    let scope;
    try {
      scope = self.normalizeScope(extractProjectScopeInput(options));
    } catch (error) {
      self.recordDenied(runnerId, 'deps_for', 'SCOPE_DENIED', { invalidProjectScope: true }, typeof options.runId === 'string' && options.runId ? { runId: options.runId } : null);
      throw error;
    }
    const target = executionTarget(options);
    const desktop = target.screenDriverId === 'linux-desktop';
    const capability = desktop ? 'desktop-screen' : 'browser-screen';
    const auditDenial = (name, code, args, ctx) => {
      self.recordDenied(runnerId, name, code, {
        ...(args && typeof args === 'object' ? args : {}),
        ...(scope ? { primaryProjectId: scope.primaryProjectId } : {})
      }, ctx && typeof ctx.runId === 'string' && ctx.runId ? ctx : (typeof options.runId === 'string' && options.runId ? { runId: options.runId } : null));
    };
    const denyProjectGlobalStore = (id, name, args, ctx) => {
      if (scope?.primaryProjectId) {
        auditDenial(name, 'SCOPE_DENIED', { ...(args && typeof args === 'object' ? args : {}), botId: id }, ctx);
        fail('项目会话中不能读取全局 BOT 记忆或个人文件', 'SCOPE_DENIED');
      }
    };
    const selected = () => {
      if (typeof self.executionHost?.screenDriver === 'function') return self.executionHost.screenDriver(target);
      if (desktop) fail('执行宿主未提供完整桌面驱动', 'HOST_CAPABILITY_UNAVAILABLE');
      return self.screens;
    };
    const guardedTarget = ctx => {
      const request = executionTarget(ctx);
      for (const key of Object.keys(target)) if (request[key] !== undefined && request[key] !== target[key]) fail('任务的屏幕目标已变化', 'SCREEN_TARGET_MISMATCH');
      return { ...request, ...target };
    };
    const admin = (name = 'admin', args, ctx) => {
      if (self.executionHost) self.executionHost.requireCapability('agent-tools');
      self.bot(runnerId);
      if (!effectiveBotPermissions(self.getState(), runnerId, scope).manageBots) {
        auditDenial(name, 'SCOPE_DENIED', args, ctx);
        fail('只有当前主 Bot 可以管理组织', 'SCOPE_DENIED');
      }
    };
    const scoped = (id, name = 'scoped', args, ctx) => {
      self.bot(runnerId); self.bot(id);
      if (options.selfOnly && id !== runnerId) {
        auditDenial(name, 'SCOPE_DENIED', { ...(args && typeof args === 'object' ? args : {}), botId: id }, ctx);
        fail('接收任务的Bot只能访问自己的工作屏幕', 'SCOPE_DENIED');
      }
      if (id !== runnerId) admin(name, { ...(args && typeof args === 'object' ? args : {}), botId: id }, ctx);
      return id;
    };
    const beforeScreen = (id, ctx, name = 'screen') => {
      scoped(id, name, { botId: id }, ctx); check(ctx && ctx.signal);
      if (!self.nodeLocalExecution && self.bot(id).executionLocation === 'node') fail('节点 Bot 的屏幕请通过 tasks_dispatch 浏览器任务使用，未回退本机屏幕', 'REMOTE_TASK_REQUIRED');
      if (options.beforeScreen !== undefined) {
        if (typeof options.beforeScreen !== 'function') fail('屏幕执行前检查无效', 'BAD_EXECUTION_GUARD');
        const result = options.beforeScreen(id, ctx);
        if (result && typeof result.then === 'function') fail('屏幕执行前检查必须同步', 'BAD_EXECUTION_GUARD');
      }
      if (desktop && !effectiveBotPermissions(self.getState(), id, scope).desktop) {
        auditDenial(name, 'DESKTOP_PERMISSION_DENIED', { botId: id }, ctx);
        fail('这个 Bot 尚未获得云桌面权限', 'DESKTOP_PERMISSION_DENIED');
      }
      if (!effectiveBotPermissions(self.getState(), id, scope).screen) {
        // A workspace CLI keeps its persisted API-tool flag disabled. Only an
        // owned, explicit browser turn may supply this live authorization;
        // neither tool arguments nor an organization instance can grant it.
        const personal = !scope?.primaryProjectId && (!ctx || !(ctx.orgSpaceId || ctx.workspaceId || ctx.instanceId));
        const turnBrowser = !desktop && options.selfOnly === true && id === runnerId && personal &&
          typeof options.authorizeBrowser === 'function' && options.authorizeBrowser(id, ctx) === true;
        if (!turnBrowser) {
          auditDenial(name, 'SCREEN_PERMISSION_DENIED', { botId: id }, ctx);
          fail('这个 Bot 尚未获得屏幕操作权限，请由主 Bot 显式开启工具权限', 'SCREEN_PERMISSION_DENIED');
        }
      }
    };
    const screenOptions = (id, ctx, input = false, name = 'screen') => {
      beforeScreen(id, ctx, name);
      if (self.executionHost) self.executionHost.requireCapability(capability, guardedTarget(ctx));
      const observed = observations.get(id);
      return { ...target, actor: 'agent', signal: ctx && ctx.signal,
        trackDependency: ctx && ctx.trackDependency,
        holderId: ctx && ctx.runId,
        onWaiting: waiting => {
          try { if (typeof options.onResourceWaiting === 'function') options.onResourceWaiting(id, waiting, ctx); } catch (_) {}
        },
        generation: observed && typeof observed === 'object' ? observed.generation : observed,
        ...(input && observed && typeof observed === 'object' ? { inputRevision: observed.inputRevision } : {}),
        ...(input && ctx && ctx.actionState ? { actionState: ctx.actionState } : {}) };
    };
    const claim = (id, ctx, name = 'screen') => { beforeScreen(id, ctx, name); if (self.claimScreen) self.claimScreen(id, ctx && ctx.runId); touched.add(id); };
    const capture = async (id, ctx) => {
      claim(id, ctx, 'screen_capture'); check(ctx && ctx.signal);
      const shot = unwrap(await selected().capture(id, screenOptions(id, ctx, false, 'screen_capture')));
      beforeScreen(id, ctx, 'screen_capture');
      observations.set(id, { generation: shot.generation, inputRevision: shot.inputRevision }); return shot;
    };
    const beforeBrowser = (id, ctx, name = 'browser') => {
      beforeScreen(id, ctx, name);
      if (desktop) fail('桌面任务不支持浏览器元素工具', 'BROWSER_DOM_UNAVAILABLE');
      if (process.env.OPENBOT_BROWSER_LEGACY === '1') fail('新版浏览器能力已关闭，请使用原有截图与坐标操作', 'BROWSER_DOM_UNAVAILABLE');
      // Space instances must never inherit a personal Bot's signed-in profile.
      // The space executor can enable this only after supplying a scoped driver.
      if (ctx && (ctx.orgSpaceId || ctx.workspaceId || ctx.instanceId)) fail('空间实例的浏览器身份尚未接通，未使用个人Bot登录态', 'BROWSER_SCOPE_UNSUPPORTED');
    };
    const browserSnapshot = async (id, ctx) => {
      beforeBrowser(id, ctx, 'browser_snapshot'); claim(id, ctx, 'browser_snapshot');
      if (typeof selected().browserSnapshot !== 'function') fail('当前浏览器不支持元素读取，可使用截图兜底', 'BROWSER_DOM_UNAVAILABLE');
      const result = unwrap(await selected().browserSnapshot(id, screenOptions(id, ctx, false, 'browser_snapshot')));
      beforeBrowser(id, ctx, 'browser_snapshot');
      if (typeof result.snapshotId !== 'string' || !result.snapshotId || !Number.isSafeInteger(result.generation) || !Number.isSafeInteger(result.inputRevision)) {
        observations.delete(id);
        fail('浏览器没有返回可核验的页面快照', 'INVALID_BROWSER_OBSERVATION');
      }
      observations.set(id, { generation: result.generation, inputRevision: result.inputRevision, snapshotId: result.snapshotId });
      return result;
    };
    const deps = {
      listBots: ctx => { admin('bots_list', undefined, ctx); return self.getState().bots.map(b => ({ ...modelBotProjection(b), primary: effectiveBotPermissions(self.getState(), b, scope).manageBots,
        permissions: effectiveBotPermissions(self.getState(), b, scope), permissionRevision: revisionOf(b) })); },
      getBot: (id, ctx) => { denyProjectGlobalStore(id, 'bots_get', { botId: id }, ctx); scoped(id, 'bots_get', { botId: id }, ctx); const bot = self.bot(id); return { ...modelBotProjection(bot),
        permissions: effectiveBotPermissions(self.getState(), bot, scope), permissionRevision: revisionOf(bot) }; },
      listAgents: async ctx => { admin('agents_list', undefined, ctx); const found = await agents.detectAgents(); check(ctx && ctx.signal); admin('agents_list', undefined, ctx); return found.filter(a => a.installed); },
      createBot: async (req, ctx) => {
        check(ctx && ctx.signal); admin('bots_create', { name: req?.name }, ctx);
        for (const key of ['toolsEnabled', 'containerEnabled']) {
          if (Object.hasOwn(req, key) && typeof req[key] !== 'boolean') fail('权限字段必须是布尔值：' + key, 'BAD_ARGS');
        }
        let agent = null;
        if (req.agentId) {
          const spec = agents.getSpec(req.agentId);
          const found = (await agents.detectAgents()).find(a => a.id === req.agentId && a.installed);
          check(ctx && ctx.signal); admin('bots_create', { name: req?.name }, ctx);
          if (!spec || !found) fail('这个执行器尚未安装');
          if (req.transport === 'acp' && !spec.acp) fail('这个执行器没有 ACP 模式');
          agent = { id: spec.id, transport: req.transport === 'acp' ? 'acp' : 'cli', model: '' };
        }
        const parent = self.bot(runnerId);
        const bot = { id: 'bot_' + crypto.randomBytes(8).toString('hex'), name: String(req.name).slice(0, 24), persona: String(req.persona || ''),
          model: req.model || parent.model || '', providerId: parent.providerId || '', harness: '', temperature: 0.7, agent,
          supervisionEnabled: false, toolsEnabled: req.toolsEnabled === true, containerEnabled: req.containerEnabled === true, permissionRevision: 0,
          color: '#7aa2f7', avatar: 'pal-peek', messages: [], files: [], skills: [],
          memory: { profile: '', journal: [] }, summary: { text: '', upTo: 0 }, channels: {} };
        check(ctx && ctx.signal); admin('bots_create', { name: req?.name }, ctx);
        self.store.ensureSpace(bot.id); self.getState().bots.push(bot);
        try { self.save(); }
        catch (error) { self.getState().bots = self.getState().bots.filter(candidate => candidate !== bot); throw error; }
        return { ...modelBotProjection(bot), permissions: effectiveBotPermissions(self.getState(), bot, scope),
          ...(self.notificationWarning ? { warning: self.notificationWarning } : {}) };
      },
      updateBot: (id, patch, ctx) => {
        check(ctx && ctx.signal); admin('bots_update', { botId: id }, ctx);
        const bot = self.bot(id), clean = {}, previous = {};
        for (const [key, limit] of Object.entries({ name: 24, persona: 8000, model: 160, title: 80, section: 80 })) {
          if (!Object.hasOwn(patch || {}, key)) continue;
          if (typeof patch[key] !== 'string') fail('配置字段必须是文字：' + key, 'BAD_ARGS');
          clean[key] = (key === 'persona' ? patch[key] : patch[key].trim()).slice(0, limit);
          if (key === 'name' && !clean[key]) fail('名字不能为空', 'BAD_ARGS');
          previous[key] = { present: Object.hasOwn(bot, key), value: bot[key] };
        }
        let permissionChanged = false;
        for (const key of ['toolsEnabled', 'containerEnabled']) {
          if (!Object.hasOwn(patch || {}, key)) continue;
          if (typeof patch[key] !== 'boolean') fail('权限字段必须是布尔值：' + key, 'BAD_ARGS');
          clean[key] = patch[key];
          previous[key] = { present: Object.hasOwn(bot, key), value: bot[key] };
          if ((bot[key] === true) !== patch[key]) permissionChanged = true;
        }
        if (permissionChanged) {
          clean.permissionRevision = nextPermissionRevision(bot);
          previous.permissionRevision = { present: Object.hasOwn(bot, 'permissionRevision'), value: bot.permissionRevision };
        }
        if (!Object.keys(clean).length) fail('没有要改的配置字段', 'BAD_ARGS');
        const settingsRevision = bot.settingsRevision || 0;
        if (!Number.isSafeInteger(settingsRevision) || settingsRevision < 0 || settingsRevision === Number.MAX_SAFE_INTEGER) fail('Bot配置版本无效', 'STALE_REVISION');
        previous.settingsRevision = { present: Object.hasOwn(bot, 'settingsRevision'), value: bot.settingsRevision };
        clean.settingsRevision = settingsRevision + 1;
        assertExecutorSettingsPatch(bot, clean);
        Object.assign(bot, clean);
        try { self.save(); }
        catch (error) {
          for (const [key, old] of Object.entries(previous)) {
            if (old.present) bot[key] = old.value;
            else delete bot[key];
          }
          throw error;
        }
        return { ok: true, botId: id, permissions: effectiveBotPermissions(self.getState(), bot, scope), permissionRevision: revisionOf(bot),
          ...(self.notificationWarning ? { warning: self.notificationWarning } : {}) };
      },
      removeBot: async (id, ctx) => {
        admin('bots_remove', { botId: id }, ctx); self.bot(id);
        if (id === runnerId || id === self.getState().primaryBotId) fail('请先显式更换主 Bot，再删除旧主 Bot');
        const assertRemovalCompatible = () => {
          if (self.assertStateCompatibility === undefined) return;
          if (typeof self.assertStateCompatibility !== 'function') fail('删除前配置检查无效', 'BAD_EXECUTION_GUARD');
          const state = self.getState();
          const checked = self.assertStateCompatibility({ ...state, bots: state.bots.filter(bot => bot.id !== id) });
          if (checked && typeof checked.then === 'function') {
            // This boundary must complete before any effects. Consume a bad
            // asynchronous guard's rejection without allowing deletion to run.
            Promise.resolve(checked).catch(() => {});
            fail('删除前配置检查必须同步', 'BAD_EXECUTION_GUARD');
          }
        };
        assertRemovalCompatible();
        for (const task of self.board.list(id)) if (['queued', 'running'].includes(task.status)) self.board.cancel(task.id);
        unwrap(await self.hub.unbind(id)); check(ctx && ctx.signal); admin('bots_remove', { botId: id }, ctx);
        assertRemovalCompatible();
        selected().close(id);
        const state = self.getState(), previousBots = state.bots;
        state.bots = state.bots.filter(b => b.id !== id);
        try { self.save(); }
        catch (error) { state.bots = previousBots; throw error; }
        return { ok: true, botId: id, filesRetained: true };
      },
      getPrimary: () => self.getState().primaryBotId,
      setPrimary: (id, ctx) => { admin('primary_set', { botId: id }, ctx); return self.setPrimary(id); },
      dispatch: async (req, ctx) => { admin('tasks_dispatch', { botId: req?.botId }, ctx); return await self.dispatch(req, ctx, runnerId); },
      listTasks: (req, ctx) => { if (req.botId) scoped(req.botId, 'tasks_list', { botId: req.botId }, ctx); else admin('tasks_list', undefined, ctx); return self.board.list(req.botId || '').slice(0, req.limit || 10); },
      waitTask: async (id, ms, ctx) => { admin('tasks_wait', { taskId: id }, ctx); const task = await self.waitTask(id, ms, ctx && ctx.signal); check(ctx && ctx.signal); admin('tasks_wait', { taskId: id }, ctx); return task; },
      supervisionWorkers: () => { self.supervisionAuthority.assertScope(options.supervisionScope,runnerId); return self.supervisionAuthority.workers(options.supervisionScope,runnerId); },
      supervisionPreview: req => { self.supervisionAuthority?.assertScope(options.supervisionScope,runnerId); if(!self.supervisionAuthority) fail('监督个人授权未开放','SUPERVISION_UNAVAILABLE');
        if (options.selfOnly || !self.supervisor) fail('监督宿主未开放', 'SUPERVISION_UNAVAILABLE');
        return self.supervisor.preview(req, runnerId); },
      supervisionStart: (req, ctx) => { check(ctx?.signal); self.supervisionAuthority.assertScope(options.supervisionScope,runnerId);
        if (options.selfOnly || !self.supervisor) fail('监督宿主未开放', 'SUPERVISION_UNAVAILABLE');
        return self.supervisor.start(req, runnerId, ctx); },
      supervisionStatus: id => { self.supervisionAuthority.assertScope(options.supervisionScope,runnerId); if (!self.supervisor) fail('监督宿主未开放', 'SUPERVISION_UNAVAILABLE'); return self.supervisor.status(runnerId, id); },
      supervisionStop: id => { self.supervisionAuthority.assertScope(options.supervisionScope,runnerId); if (!self.supervisor) fail('监督宿主未开放', 'SUPERVISION_UNAVAILABLE'); return self.supervisor.stopLegacy(runnerId, id); },
      cancelTask: (id, ctx) => { admin('tasks_cancel', { taskId: id }, ctx); if (self.supervisor?.stopTask(id)) return { ok: true, task: tasks.publicTask(self.board.get(id)) }; return unwrap(self.board.cancel(id)); },
      channelStatus: (id, ctx) => { if (id) scoped(id, 'channel_status', { botId: id }, ctx); else admin('channel_status', undefined, ctx); const list = self.hub.list(); return id ? list[id] || {} : list; },
      bindChannel: async (req, ctx) => { check(ctx && ctx.signal); admin('channel_bind', { botId: req?.botId }, ctx); self.bot(req.botId); return unwrap(await self.hub.bind(req.botId, req.token, { signal: ctx && ctx.signal })); },
      unbindChannel: async (id, ctx) => { check(ctx && ctx.signal); admin('channel_unbind', { botId: id }, ctx); self.bot(id); return unwrap(await self.hub.unbind(id)); },
      screenOpen: async (id, url, ctx) => {
        if (desktop) fail('请使用 desktop_open 打开云桌面', 'SCREEN_TARGET_MISMATCH');
        claim(id, ctx, 'screen_open'); check(ctx && ctx.signal);
        const options = screenOptions(id, ctx, false, 'screen_open');
        const validate = () => {
          beforeScreen(id, ctx, 'screen_open');
          if (self.executionHost) self.executionHost.requireCapability(capability, guardedTarget(ctx));
        };
        // Resource waiting is not navigation. This independent, side-effect
        // free gate is checked again before creating a window after a wait.
        options.beforeAcquire = validate;
        options.beforeDispatch = validate;
        const result = unwrap(await selected().navigate(id, url, options));
        beforeScreen(id, ctx, 'screen_open'); return result;
      },
      desktopOpen: async (id, ctx) => {
        if (!desktop) fail('本轮未选择云桌面目标', 'SCREEN_TARGET_MISMATCH');
        claim(id, ctx, 'desktop_open');
        const opts = screenOptions(id, ctx, false, 'desktop_open');
        opts.beforeAcquire = opts.beforeDispatch = () => beforeScreen(id, ctx, 'desktop_open');
        return unwrap(await selected().ensureSession(id, opts));
      },
      desktopLaunch: async (id, app, ctx) => {
        if (!desktop || !['editor', 'files', 'browser'].includes(app)) fail('桌面应用目标无效', 'BAD_ARGS');
        return deps.screenAct(id, { type: 'launch', app }, ctx);
      },
      screenCapture: capture,
      screenOcr: async (id, text, ctx) => {
        if (text !== undefined && (typeof text !== 'string' || !text.trim() || text.length > 160)) fail('OCR筛选文字无效', 'BAD_ARGS');
        beforeBrowser(id, ctx, 'screen_ocr'); claim(id, ctx, 'screen_ocr');
        if (self.nodeLocalExecution || target.hostId && !target.hostId.startsWith('local_') || process.platform !== 'darwin' || typeof selected().ocr !== 'function') {
          fail('OCR首期仅支持Mac本机内置浏览器', 'OCR_UNAVAILABLE');
        }
        const shot = unwrap(await selected().ocr(id, { ...screenOptions(id, ctx, false, 'screen_ocr'), ocrText: text }));
        beforeBrowser(id, ctx, 'screen_ocr');
        observations.set(id, { generation: shot.generation, inputRevision: shot.inputRevision });
        return shot;
      },
      screenAct: async (id, action, ctx) => {
        claim(id, ctx, 'screen_act'); check(ctx && ctx.signal);
        const authority = ctx && ctx.actionAuthority;
        let reservation;
        const options = screenOptions(id, ctx, true, 'screen_act');
        options.beforeDispatch = nativeAction => {
          beforeScreen(id, ctx, 'screen_act');
          if (self.executionHost) self.executionHost.requireCapability(capability, guardedTarget(ctx));
          if (!authority) return;
          const target = selected().status(id);
          reservation = authority.reserve({ screenBotId: id, type: nativeAction.type === 'launch' ? 'key' : nativeAction.type,
            units: nativeAction.type === 'click' ? nativeAction.clickCount || 1 : 1, callId: ctx.callId,
            ...(target.hostId ? { hostId: target.hostId, screenDriverId: target.screenDriverId } : {}),
            ...(target.screenId ? { screenId: target.screenId } : {}),
            ...(Number.isSafeInteger(target.generation) ? { generation: target.generation } : {}),
            ...(Number.isSafeInteger(target.inputRevision) ? { inputRevision: target.inputRevision + 1 } : {}),
            ...(ctx.approvalId ? { approvalId: ctx.approvalId } : {}) });
        };
        let result;
        try {
          result = action.type === 'launch' ? await selected().launch(id, action.app, options) : await selected().act(id, action, options);
        } catch (error) {
          // A thrown dependency cannot prove whether the OS accepted input.
          if (reservation) authority.settle(reservation.id, { state: 'unknown' });
          throw error;
        }
        if (reservation) authority.settle(reservation.id, { state: result && result.actionOutcome || (result && result.actionApplied ? 'applied' : result && result.ok === false ? 'not-applied' : 'unknown') });
        return unwrap({ ...result, screenBotId: id,
          ...(ctx && (ctx.taskId || ctx.actionTaskId) ? { taskId: ctx.taskId || ctx.actionTaskId } : {}),
          ...(ctx && ctx.actionTaskId ? { actionTaskId: ctx.actionTaskId } : {}),
          ...(ctx && ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : {}),
          ...(ctx && ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx && ctx.approvalId ? { approvalId: ctx.approvalId } : {}),
          ...(reservation ? { reservationId: reservation.id } : {}) });
      },
      browserSnapshot,
      browserTabs: async (id, ctx) => {
        beforeBrowser(id, ctx, 'browser_tabs'); claim(id, ctx, 'browser_tabs');
        if (typeof selected().browserTabs !== 'function') fail('当前浏览器不支持标签管理', 'BROWSER_DOM_UNAVAILABLE');
        const result = unwrap(await selected().browserTabs(id, screenOptions(id, ctx, false, 'browser_tabs')));
        beforeBrowser(id, ctx, 'browser_tabs'); return result;
      },
      browserFiles: async (id, ctx) => {
        beforeBrowser(id, ctx, 'browser_files'); claim(id, ctx, 'browser_files');
        if (typeof selected().browserFiles !== 'function') fail('浏览器任务附件通道不可用', 'BROWSER_FILES_UNAVAILABLE');
        const result = unwrap(await selected().browserFiles(id, screenOptions(id, ctx, false, 'browser_files')));
        beforeBrowser(id, ctx, 'browser_files'); return result;
      },
      browserAct: async (id, action, ctx) => {
        beforeBrowser(id, ctx, 'browser_act'); claim(id, ctx, 'browser_act');
        if (typeof selected().browserAct !== 'function') fail('当前浏览器不支持元素操作，可使用截图兜底', 'BROWSER_DOM_UNAVAILABLE');
        const readOnly = action && action.type === 'wait';
        const actionTypes = { click: 'click', fill: 'type', select: 'type', upload: 'type', tab: 'key', dialog: 'key' };
        if (!readOnly && !actionTypes[action && action.type]) fail('不支持的网页操作', 'BAD_BROWSER_ACTION');
        const observed = observations.get(id);
        if (!readOnly && (!observed || typeof observed !== 'object' || !observed.snapshotId)) fail('请先读取当前网页元素，再按引用操作', 'STALE_BROWSER_SNAPSHOT');
        const authority = ctx && ctx.actionAuthority;
        const options = screenOptions(id, ctx, !readOnly, 'browser_act');
        options.snapshotId = observed && observed.snapshotId;
        let reservation;
        if (!readOnly) options.beforeDispatch = nativeAction => {
          beforeBrowser(id, ctx, 'browser_act');
          if (self.executionHost) self.executionHost.requireCapability(capability, guardedTarget(ctx));
          const type = actionTypes[(nativeAction && nativeAction.type) || action.type];
          if (!type) fail('不支持的网页动作预算', 'BAD_BROWSER_ACTION');
          if (!authority) return;
          const target = selected().status(id);
          reservation = authority.reserve({ screenBotId: id, type, units: 1, callId: ctx.callId,
            ...(target.hostId ? { hostId: target.hostId, screenDriverId: target.screenDriverId } : {}),
            ...(target.screenId ? { screenId: target.screenId } : {}),
            ...(Number.isSafeInteger(target.generation) ? { generation: target.generation } : {}),
            ...(Number.isSafeInteger(target.inputRevision) ? { inputRevision: target.inputRevision + 1 } : {}),
            ...(ctx.approvalId ? { approvalId: ctx.approvalId } : {}) });
        };
        let result;
        try {
          result = await selected().browserAct(id, { ...action, ...(observed && observed.snapshotId ? { snapshotId: observed.snapshotId } : {}) }, options);
        } catch (error) {
          if (reservation) authority.settle(reservation.id, { state: 'unknown' });
          observations.delete(id);
          throw error;
        }
        // Dispatched is not the same as confirmed. A timeout/no-ack keeps the
        // quota spent as unknown; it must never become a retry allowance.
        if (reservation) authority.settle(reservation.id, { state: result && result.ok === true && result.actionApplied ? 'applied'
          : result && result.ok === false && !result.actionApplied ? 'not-applied' : 'unknown' });
        if (!readOnly && (!result || result.actionApplied || result.ok !== false)) observations.delete(id);
        return unwrap({ ...result, screenBotId: id,
          ...(ctx && (ctx.taskId || ctx.actionTaskId) ? { taskId: ctx.taskId || ctx.actionTaskId } : {}),
          ...(ctx && ctx.actionTaskId ? { actionTaskId: ctx.actionTaskId } : {}),
          ...(ctx && ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : {}),
          ...(ctx && ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx && ctx.approvalId ? { approvalId: ctx.approvalId } : {}),
          ...(reservation ? { reservationId: reservation.id } : {}) });
      },
      readMemory: (id, query, ctx) => {
        denyProjectGlobalStore(id, 'memory_read', { botId: id }, ctx);
        scoped(id, 'memory_read', { botId: id }, ctx);
        if (typeof self.store?.assertMemoryAvailable === 'function') self.store.assertMemoryAvailable();
        return readPersonalMemory(self.bot(id).memory, id, query);
      },
      // Internal policy metadata, not an agent tool or business effect. The
      // execution identity is closed over, never chosen by model input.
      memoryOutputGuard: Object.freeze({ check: text => self.guardMemoryOutput(runnerId, text) }),
      writeMemory: (id, req, ctx) => {
        admin('memory_write', { botId: id }, ctx); const bot = self.bot(id), state = self.getState();
        const before = readPersonalMemory(bot.memory, id);
        const memory = applyPersonalMemory(bot.memory, id, req);
        const candidate = normalizePrimary({ ...state, bots: state.bots.map(item => item.id === id ? { ...item, memory } : item) });
        const saved = unwrap(self.store.save(candidate));
        // Only publish the new reference after the durable transaction commits.
        bot.memory = candidate.bots.find(item => item.id === id).memory;
        let warning = saved.warning || '';
        try { if (typeof self.changed === 'function') self.changed(state); }
        catch (_) { warning = '记忆已保存，但界面通知未送达；请刷新核查，不要重复执行。'; }
        const result = readPersonalMemory(bot.memory, id);
        const changedRecord = result.records.find(item => !before.records.some(old => old.id === item.id && old.version === item.version));
        return { ok: true, ...result, receipt: { scope: 'bot-private', botId: id, revision: result.revision,
          operation: req.operation || (req.profile !== undefined ? 'replace-profile' : 'append-journal'),
          guarantee: 'existing-record-id-version-and-deletion-fence',
          excludes: ['chat-history', 'external-files', 'backups', 'other-bots'],
          semanticRecreationPrevented: false,
          ...(changedRecord ? { recordId: changedRecord.id, version: changedRecord.version } : {}) },
          ...(warning ? { warning } : {}) };
      },
      listFiles: (id, ctx) => { denyProjectGlobalStore(id, 'files_list', { botId: id }, ctx); scoped(id, 'files_list', { botId: id }, ctx); return self.bot(id).files || []; },
      readFile: (id, name, ctx) => { denyProjectGlobalStore(id, 'files_read', { botId: id, name }, ctx); scoped(id, 'files_read', { botId: id, name }, ctx); return { name, content: self.store.readFile(id, name, { strict: true }) }; },
      writeFile: (req, ctx) => {
        const { botId: id, name, content } = req;
        admin('files_write', { botId: id, name }, ctx); const bot = self.bot(id); const saved = unwrap(self.store.writeFile(id, name, content));
        const safeName = pathName(saved.path);
        const file = { id: 'f_tool_' + crypto.randomBytes(6).toString('hex'), name: safeName, content: String(content), size: String(content).length, ts: Date.now() };
        bot.files = (bot.files || []).filter(f => f.name !== safeName); bot.files.push(file); self.save(); return { ok: true, name: safeName, bytes: saved.bytes };
      },
      // 文件呈现：只推卡片给用户，不返回内容。路径校验在注入的实现里（file-viewer）。
      presentFile: (id, name, ctx) => {
        denyProjectGlobalStore(id, 'present_file', { botId: id, name }, ctx);
        scoped(id, 'present_file', { botId: id, name }, ctx);
        if (typeof self.presentFile !== 'function') fail('这条执行线不支持把文件呈现给用户', 'UNSUPPORTED');
        return self.presentFile(id, name);
      }
    };
    return options.selfOnly ? Object.fromEntries([...(desktop ? ['desktopOpen', 'desktopLaunch', 'screenCapture', 'screenAct'] : ['screenOpen', 'screenCapture', 'screenOcr', 'screenAct', 'browserSnapshot', 'browserAct', 'browserTabs', 'browserFiles']), 'memoryOutputGuard'].map(key => [key, deps[key]])) : deps;
  }
}
function pathName(file) { return require('path').basename(file); }
module.exports = { DesktopTools, normalizePrimary };
