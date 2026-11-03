'use strict';

const path = require('path');
const os = require('os');
const { createHash } = require('node:crypto');
const { validBotId } = require('./persistence');
const { resolveDshRuntimeModule } = require('./dsh-module');
const { instanceIdOf, dshInstanceDirectory } = require('./task-instance');
const { createToolPolicy, bounded, checkAbort, failure, normalizeReply, getTool, RISK } = require('./tools');

const DSH_VERSION = '0.2.1-rc.2';
const DSH_RUNTIME_VERSION = '0.6.0';
const PROXY_TOOL = 'openbot_policy_execute';
const profileInitializations = new Map();

async function readOrCreateProfile(profiles, botId, rootDir, expectedWorkbench) {
  const key = rootDir + '\0' + botId;
  const initializing = profileInitializations.get(key);
  if (initializing) { await initializing; return profiles.get(botId); }
  try { return await profiles.get(botId); }
  catch (error) {
    const existing = profileInitializations.get(key);
    if (existing) { await existing; return profiles.get(botId); }
    if (error.code !== 'PROFILE_NOT_FOUND') throw error;
    if (expectedWorkbench) throw failure('工作台所用的 BOT 环境已移除，请刷新后重新操作', 'DSH_WORKBENCH_STALE');
    let pending = profileInitializations.get(key);
    if (!pending) {
      pending = profiles.configure({ botId, plugins: [] });
      profileInitializations.set(key, pending);
      pending.finally(() => { if (profileInitializations.get(key) === pending) profileInitializations.delete(key); }).catch(() => {});
    }
    await pending;
    return profiles.get(botId);
  }
}

function resolveBotId(options) {
  const ids = [options.botId, options.context && options.context.botId, options.bot && options.bot.id]
    .filter(id => id !== undefined && id !== null);
  if (!ids.length || ids.some(id => !validBotId(id))) throw failure('DSH 执行需要明确的 Bot ID', 'DSH_BOT_ID_REQUIRED');
  if (ids.some(id => id !== ids[0])) throw failure('DSH 执行的 Bot 身份不一致', 'DSH_BOT_ID_MISMATCH');
  return ids[0];
}

function resolveRuntimeHome(options) {
  const root = options.dshRuntimeRoot || process.env.OPENBOT_DSH_RUNTIME_HOME;
  if (typeof root !== 'string' || !path.isAbsolute(root) || [os.homedir(), path.parse(root).root].includes(path.resolve(root))) {
    throw failure('请显式配置独立的 DSH BOT 运行目录', 'DSH_RUNTIME_HOME_REQUIRED');
  }
  return path.resolve(root);
}

async function loadRuntime(options) {
  let location = options.dshRuntimeModule || process.env.OPENBOT_DSH_RUNTIME_MODULE || '@openbot/bot-agent-runtime';
  let runtime;
  try { runtime = await import(resolveDshRuntimeModule(location)); }
  catch (error) {
    throw Object.assign(failure('DSH BOT 底座尚未安装或无法加载', 'DSH_RUNTIME_UNAVAILABLE'), { cause: error });
  }
  if (runtime.DSH_VERSION !== DSH_VERSION || runtime.RUNTIME_VERSION !== DSH_RUNTIME_VERSION || typeof runtime.BotProfileStore !== 'function'
    || typeof runtime.runDshProfile !== 'function' || typeof runtime.createHarnessPlan !== 'function' || typeof runtime.verifyHarnessPlan !== 'function') {
    throw failure('DSH BOT 底座版本或接口不匹配', 'DSH_RUNTIME_VERSION_MISMATCH');
  }
  return runtime;
}

function privatePluginStrings(profile) {
  const values = profile.plugins.flatMap(plugin => [plugin.modulePath, plugin.bundlePath]);
  const collect = (item, depth = 0) => {
    if (!item || typeof item !== 'object' || depth > 8) return;
    for (const [key, value] of Object.entries(item)) {
      if (/(token|secret|password|apikey|api_key|authorization|credential)/i.test(key) && typeof value === 'string' && value) values.push(value);
      else if (value && typeof value === 'object') collect(value, depth + 1);
    }
  };
  profile.plugins.forEach(plugin => collect(plugin.config));
  return values.filter(Boolean);
}

function scrubPluginData(value, privateStrings) {
  if (typeof value === 'string') {
    for (const secret of privateStrings) value = value.split(secret).join('[已隐藏插件资料]');
    return value;
  }
  if (Array.isArray(value)) return value.map(item => scrubPluginData(item, privateStrings));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /^(modulePath|bundlePath|config|configuration|pluginCatalog)$/i.test(key) ? '[已隐藏插件配置]' : scrubPluginData(item, privateStrings)]));
  return value;
}

function normalizedAllowedTools(allowedTools) {
  return Array.isArray(allowedTools) ? [...new Set(allowedTools.map(name => String(name || '').trim().replace(/[.\s/]+/g, '_').toLowerCase()).filter(Boolean))] : undefined;
}

function capabilityInventory(profile, allowedTools, capabilities = profile.capabilities) {
  const allowed = Array.isArray(allowedTools) ? new Set(normalizedAllowedTools(allowedTools)) : null;
  const privateStrings = privatePluginStrings(profile);
  return capabilities.map(capability => ({ id: capability.id, pluginId: capability.pluginId,
    title: scrubPluginData(capability.title || capability.id, privateStrings), tools: capability.tools.slice(),
    allowedTools: capability.tools.filter(name => !allowed || allowed.has(name)) }));
}

function createTaskPlan(runtime, profile, options) {
  return runtime.createHarnessPlan({ profile, taskType: options.dshTaskType, capabilityIds: options.dshCapabilityIds,
    allowedTools: normalizedAllowedTools(options.allowedTools) });
}

function publicHarnessPlan(profile, plan) {
  return scrubPluginData({ schema: plan.schema, botId: plan.botId, profileRevision: plan.profileRevision,
    revision: plan.revision, selection: structuredClone(plan.selection), allowedTools: plan.allowedTools.slice(),
    capabilities: capabilityInventory(profile, plan.allowedTools, plan.capabilities), decisions: structuredClone(plan.decisions),
    workbench: structuredClone(plan.workbench) }, privatePluginStrings(profile));
}

function workbenchSnapshot(plan) {
  const view = structuredClone(plan.workbench);
  return { ...view, planRevision: plan.revision,
    revision: createHash('sha256').update(JSON.stringify([view.revision, plan.revision])).digest('hex') };
}

function assertExpectedWorkbench(expected, profile, plan) {
  if (expected && (expected.botId !== profile.botId || expected.profileRevision !== profile.revision
    || expected.planRevision !== plan.revision || expected.workbenchRevision !== workbenchSnapshot(plan).revision)) {
    throw failure('工作台或任务能力已变化，请刷新后重新操作', 'DSH_WORKBENCH_STALE');
  }
}

/** Backend composition helper: read an existing BOT without creating its environment. */
async function readDshProfileContext(options = {}) {
  checkAbort(options.signal);
  const botId = resolveBotId(options), rootDir = resolveRuntimeHome(options), runtime = await loadRuntime(options);
  const profile = await new runtime.BotProfileStore({ rootDir, pluginCatalog: options.dshPluginCatalog || [] }).get(botId);
  return { runtime, profile };
}

/** Inspect an existing BOT's selected capabilities without creating or changing its profile. */
async function inspectDshCapabilities(options = {}) {
  const { runtime, profile } = await readDshProfileContext(options);
  const botId = profile.botId;
  const plan = createTaskPlan(runtime, profile, options);
  const visiblePlan = publicHarnessPlan(profile, plan);
  return { botId, profileRevision: profile.revision, dshVersion: profile.dshVersion,
    plugins: profile.plugins.map(plugin => ({ id: plugin.id, version: plugin.version })),
    capabilities: capabilityInventory(profile, plan.allowedTools, plan.capabilities), harnessPlan: visiblePlan, workbench: workbenchSnapshot(visiblePlan) };
}

/** Run DSH scheduling while OpenBot retains the provider transcript and every tool effect. */
async function runDshAgent(options = {}, expectedWorkbench) {
  if (options.extraTools !== undefined) throw failure('DSH 插件工具必须通过受信任插件目录装配', 'DSH_PLUGIN_CATALOG_REQUIRED');
  const botId = resolveBotId(options);
  const rootDir = resolveRuntimeHome(options);
  const runtime = await loadRuntime(options);
  checkAbort(options.signal);
  const profiles = new runtime.BotProfileStore({ rootDir, pluginCatalog: options.dshPluginCatalog || [] });
  const canonicalProfile = await readOrCreateProfile(profiles, botId, rootDir, expectedWorkbench);
  const canonicalPlan = createTaskPlan(runtime, canonicalProfile, options);
  // Reviewed workbench revisions contain canonical paths. Check them before
  // deriving the instance revision, whose paths must necessarily differ.
  assertExpectedWorkbench(expectedWorkbench, canonicalProfile, canonicalPlan);
  if (options.dshExpectedProfileRevision !== undefined && options.dshExpectedProfileRevision !== canonicalProfile.revision) {
    throw failure('BOT 配置已变化，请核对后重新执行', 'PROFILE_CHANGED');
  }
  const ids = [options.instanceId, options.context?.instanceId].filter(value => value !== undefined);
  if (ids.some(id => id !== ids[0]) || ids.length && options.context?.taskId !== undefined && options.context.taskId !== ids[0]) {
    throw failure('任务执行实例归属无效', 'INVALID_TASK_INSTANCE');
  }
  const instanceId = ids.length ? instanceIdOf({ id: ids[0] }) : undefined;
  if (instanceId && (!Array.isArray(options.allowedTools) || normalizedAllowedTools(options.allowedTools).length)) {
    throw failure('独立执行实例当前仅支持无工具文字任务', 'DSH_INSTANCE_TEXT_ONLY');
  }
  let profile = canonicalProfile, harnessPlan = canonicalPlan;
  if (instanceId) {
    const instanceRoot = dshInstanceDirectory({ rootDir, instanceId, create: true });
    const instanceProfiles = new runtime.BotProfileStore({ rootDir: instanceRoot, pluginCatalog: options.dshPluginCatalog || [] });
    // Recompile only reviewed declarative configuration. No account homes,
    // old logs, transcripts, or derived profile paths are copied.
    profile = await instanceProfiles.configure({ botId, ...structuredClone(canonicalProfile.configuration) });
    harnessPlan = createTaskPlan(runtime, profile, options);
  }
  const assertCanonicalCurrent = async () => {
    checkAbort(options.signal);
    if (!instanceId) return;
    const current = await profiles.get(botId);
    if (current.revision !== canonicalProfile.revision) throw failure('BOT 配置已变化，请核对后重新执行', 'PROFILE_CHANGED');
    assertExpectedWorkbench(expectedWorkbench, current, createTaskPlan(runtime, current, options));
  };
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const privateStrings = privatePluginStrings(profile);
  let policy, pluginSchemas, activePluginDispatch;
  const originalCalls = new Map();
  let batchOpen = false;
  let fatalError;
  let toolQueue = Promise.resolve();
  const failRun = error => { fatalError = fatalError || error; controller.abort(); return error; };
  const withRuntimeSignal = async (requestSignal, operation) => {
    const abort = () => controller.abort(requestSignal.reason);
    if (requestSignal?.aborted) abort();
    else requestSignal?.addEventListener('abort', abort, { once: true });
    try { return await operation(); }
    finally { requestSignal?.removeEventListener('abort', abort); }
  };
  const initializePolicy = modelTools => {
    if (!Array.isArray(modelTools)) throw failure('DSH 没有提供插件工具清单', 'DSH_PLUGIN_SCHEMA_INVALID');
    const selected = new Set(harnessPlan.allowedTools);
    const definitions = [], seen = new Set();
    for (const raw of modelTools) {
      const tool = raw && raw.function;
      if (!tool || !selected.has(tool.name)) continue;
      if (seen.has(tool.name) || tool.name === PROXY_TOOL || getTool(tool.name)) throw failure('DSH 插件工具名与已注册工具冲突', 'DSH_PLUGIN_TOOL_CONFLICT');
      const serializedSchema = JSON.stringify(tool.parameters) || '';
      if (privateStrings.some(value => serializedSchema.includes(JSON.stringify(value).slice(1, -1)))) {
        // Defaults, enums and consts affect validation. Reject private data
        // rather than replacing it and silently changing the tool contract.
        throw failure('DSH 插件参数 Schema 含有私密资料，未发送给模型', 'DSH_PLUGIN_SCHEMA_PRIVATE');
      }
      seen.add(tool.name);
      definitions.push({ name: tool.name, description: tool.description || '', parameters: tool.parameters });
    }
    if ([...selected].some(name => !seen.has(name))) throw failure('DSH 插件工具清单与 Profile 能力不一致', 'DSH_PLUGIN_SCHEMA_INVALID');
    definitions.sort((a, b) => a.name.localeCompare(b.name));
    const signature = JSON.stringify(definitions);
    if (policy) {
      if (signature !== pluginSchemas) throw failure('执行中的 DSH 插件工具清单已变化', 'DSH_PLUGIN_SCHEMA_CHANGED');
      return;
    }
    pluginSchemas = signature;
    const extraTools = definitions.map(definition => ({ name: definition.name,
      title: scrubPluginData(profile.capabilities.find(capability => capability.tools.includes(definition.name))?.title || definition.name, privateStrings),
      desc: scrubPluginData(definition.description, privateStrings), risk: (options.dshPluginCatalog || []).some(plugin =>
        profile.plugins.some(selectedPlugin => selectedPlugin.id === plugin.id)
        && (plugin.risk === RISK.danger || plugin.capabilities?.some(capability => capability.tools?.includes(definition.name) && capability.risk === RISK.danger))) ? RISK.danger : RISK.confirm,
      params: definition.parameters,
      async run(args, _deps, context) {
        const dispatch = activePluginDispatch;
        if (typeof dispatch !== 'function') throw failure('本次 DSH 插件派发上下文已失效', 'DSH_PLUGIN_DISPATCH_UNAVAILABLE');
        let result;
        try { result = await dispatch({ name: definition.name, arguments: args, signal: context.signal }); }
        catch (error) {
          const clean = failure(scrubPluginData(error.message || String(error), privateStrings), error.code || 'DSH_PLUGIN_ERROR');
          if (error.actionApplied) clean.actionApplied = true;
          throw clean;
        }
        if (!result || typeof result.content !== 'string') throw failure('DSH 插件未返回有效结果', 'DSH_PLUGIN_RESULT_INVALID');
        if (result.isError) return { ok: false, error: scrubPluginData(result.content, privateStrings), code: 'DSH_PLUGIN_ERROR' };
        return scrubPluginData(Object.hasOwn(result, 'value') ? result.value : result.content, privateStrings);
      }
    }));
    policy = createToolPolicy({ ...options, extraTools, signal });
  };

  const callModel = request => withRuntimeSignal(request.signal, async () => {
    try {
      await toolQueue;
      if (fatalError) throw fatalError;
      checkAbort(signal);
      await assertCanonicalCurrent();
      initializePolicy(request.tools);
      if (batchOpen) { policy.finishBatch(); batchOpen = false; }
      if (policy.stop !== 'done') return { content: policy.text || '本轮执行已停止。', tool_calls: [] };
      await policy.beforeModel();
      await assertCanonicalCurrent();
      checkAbort(signal);
      const response = await bounded(childSignal => options.callModel({
        messages: policy.messages.slice(), tools: policy.schemas, signal: childSignal
      }), request.signal || signal, policy.modelTimeoutMs, '模型调用', options.trackDependency);
      const reply = normalizeReply(response);
      const batch = policy.acceptReply(response);
      originalCalls.clear();
      batchOpen = batch.length > 0;
      const toolCalls = batch.map((original, index) => {
        const id = 'dsh_' + policy.steps + '_' + index;
        originalCalls.set(id, original);
        return { id, type: 'function', function: { name: PROXY_TOOL, arguments: '{}' } };
      });
      // Provider-native thinking/images stay only in policy.messages. DSH's
      // private session receives the scheduling transcript, not gateway keys
      // or temporary reasoning_content.
      return { content: policy.stop === 'done' ? policy.replyContent : policy.text, tool_calls: toolCalls, usage: reply.usage };
    } catch (error) { throw failRun(error); }
  });

  const executeTool = request => withRuntimeSignal(request.signal, async () => {
    const operation = toolQueue.then(async () => {
      try {
        if (fatalError) throw fatalError;
        checkAbort(signal);
        await assertCanonicalCurrent();
        if (policy.stop !== 'done') return { content: '本轮执行已停止，未执行后续操作。', isError: true };
        const original = originalCalls.get(request.id);
        if (request.name !== PROXY_TOOL || !original) throw failure('DSH 工具调用上下文已失效', 'DSH_TOOL_CONTEXT_INVALID');
        originalCalls.delete(request.id);
        activePluginDispatch = request.dispatchPlugin;
        try {
          const result = await policy.executeCall(original);
          return result ? { content: result.content, isError: !result.outcome.ok }
            : { content: '本轮执行已停止，未执行后续操作。', isError: true };
        } finally { activePluginDispatch = undefined; }
      } catch (error) { throw failRun(error); }
    });
    toolQueue = operation.catch(() => {});
    return operation;
  });

  try {
    await assertCanonicalCurrent();
    const latestUser = [...(options.messages || [])].reverse().find(message => message.role === 'user');
    const prompt = typeof latestUser?.content === 'string' ? latestUser.content : '执行当前 OpenBot 用户任务。';
    const result = await runtime.runDshProfile({ profile, harnessPlan, prompt, signal, callModel, executeTool, nodeExecutable: options.dshNodeExecutable,
      tools: [{ type: 'function', function: { name: PROXY_TOOL, description: 'Execute one already-resolved OpenBot policy call.',
        parameters: { type: 'object', properties: {}, additionalProperties: false } } }],
      ...(Number.isFinite(options.dshTimeoutMs) ? { timeoutMs: options.dshTimeoutMs } : {}) });
    await toolQueue;
    if (fatalError) throw fatalError;
    checkAbort(signal);
    await assertCanonicalCurrent();
    if (!policy) throw failure('DSH 未启动模型调度', 'DSH_MODEL_NOT_STARTED');
    if (batchOpen) policy.finishBatch();
    return { ...policy.finish(), dsh: { sessionId: result.sessionId, profileRevision: result.profileRevision,
      ...(instanceId ? { instanceId, canonicalProfileRevision: canonicalProfile.revision, instanceProfileRevision: profile.revision } : {}),
      capabilities: capabilityInventory(profile, harnessPlan.allowedTools, harnessPlan.capabilities), harnessPlan: publicHarnessPlan(profile, harnessPlan),
      workbench: workbenchSnapshot(harnessPlan), modelCalls: result.modelCalls, toolCalls: result.toolCalls, pluginCalls: result.pluginCalls } };
  } catch (error) {
    const original = fatalError || (options.signal?.aborted ? failure('已取消', 'ABORTED') : error);
    const finalError = failure((policy ? policy.publicText(scrubPluginData(original?.message || String(original), privateStrings)) : scrubPluginData(original?.message || String(original), privateStrings)),
      typeof original?.code === 'string' ? scrubPluginData(original.code, privateStrings) : 'DSH_RUNTIME_ERROR');
    if (typeof original?.name === 'string') finalError.name = scrubPluginData(original.name, privateStrings);
    if (original?.actionApplied === true) finalError.actionApplied = true;
    policy?.finish(finalError);
    throw policy ? policy.publicError(finalError) : finalError;
  }
}

module.exports = { runDshAgent, inspectDshCapabilities, DSH_VERSION, DSH_RUNTIME_VERSION,
  _dshHost: Object.freeze({ readDshProfileContext, normalizedAllowedTools, workbenchSnapshot }) };
