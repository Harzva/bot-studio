'use strict';

const fs = require('node:fs');
const path = require('path');
const os = require('os');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { validBotId } = require('./persistence');
const {
  DSH_VERSION,
  DSH_RUNTIME_VERSION,
  PROXY_TOOL,
  loadDshRuntimeCompat,
  resolveDshCandidateModule
} = require('./dsh-core-compat');
const { isModelOutputLimit } = require('./llm');
const { instanceIdOf, dshInstanceDirectory } = require('./task-instance');
const { createToolPolicy, bounded, checkAbort, failure, normalizeReply, getTool, RISK } = require('./tools');

const MAX_PLUGIN_ACTIVATIONS = 3;
const profileInitializations = new Map();
// Process-local proof binds this exact sanitized error to the host lease.
// Neither JSON error fields nor a different run can manufacture/replay it.
const verifiedCancellations = new WeakMap();
const isVerifiedDshCancellation = (error, signal) => !!signal && verifiedCancellations.get(error) === signal;
const verifiedOutputLimits = new WeakMap();
const verifiedZeroEffectErrors = new WeakMap();
const isVerifiedDshOutputLimit = (error, signal, original) => {
  const proof = verifiedOutputLimits.get(error);
  return !!signal && !!proof && proof.signal === signal && proof.original === original;
};
const isVerifiedDshZeroEffectError = (error, signal, original) => {
  const proof = verifiedZeroEffectErrors.get(error);
  return !!signal && !!original && !!proof && proof.signal === signal && proof.original === original;
};

function clearManagedBundleLinks(profile) {
  if (!profile?.envDir || !profile?.profileDir) return;
  for (const lockName of ['run.lock', 'configure.lock']) {
    try { fs.lstatSync(path.join(profile.envDir, lockName)); return; }
    catch (error) { if (error.code !== 'ENOENT') return; }
  }
  const recordFile = path.join(profile.profileDir, '.openbot-managed-bundles.json');
  try {
    let stat;
    try { stat = fs.lstatSync(recordFile); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    if (record?.schema !== 1 || !record.links || typeof record.links !== 'object' || Array.isArray(record.links)) return;
    const modules = path.join(profile.profileDir, 'node_modules');
    for (const [name, target] of Object.entries(record.links)) {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || typeof target !== 'string' || path.resolve(target) !== target) continue;
      const link = path.join(modules, name);
      let info;
      try { info = fs.lstatSync(link); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (info.isSymbolicLink() && path.resolve(path.dirname(link), fs.readlinkSync(link)) === target) {
        fs.unlinkSync(link);
      }
    }
  } catch (error) {
    console.warn('清理 DSH 受管 bundle 链接失败:', error?.message || error);
  }
}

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
  return loadDshRuntimeCompat(options);
}

function privatePluginStrings(profile, includeProfileDirs = false) {
  const values = profile.plugins.flatMap(plugin => [plugin.modulePath, plugin.bundlePath]);
  if (includeProfileDirs) values.push(profile.envDir, profile.homeDir, profile.dshHome, profile.workDir, profile.profileDir);
  const collect = (item, depth = 0) => {
    if (!item || typeof item !== 'object' || depth > (includeProfileDirs ? 20 : 8)) return;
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

function schemaContainsPrivateValue(schema, privateStrings) {
  const serialized = JSON.stringify(schema) || '';
  return privateStrings.some(value => serialized.includes(JSON.stringify(value).slice(1, -1)));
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

function approvedPluginSchemas(catalog, profile) {
  const approved = new Map();
  for (const plugin of profile.plugins) {
    const entry = catalog.find(item => item.id === plugin.id && item.version === plugin.version);
    if (!entry || !Object.hasOwn(entry, 'toolSchemas')) continue; // legacy entries have no inspected schema
    const names = new Set(entry.capabilities.flatMap(capability => capability.tools));
    if (!Array.isArray(entry.toolSchemas) || !names.size || entry.toolSchemas.length !== names.size) {
      throw failure('已审核 DSH 插件工具清单不完整', 'DSH_PLUGIN_SCHEMA_INVALID');
    }
    for (const schema of entry.toolSchemas) {
      if (!schema || !names.delete(schema.name) || approved.has(schema.name) || typeof schema.description !== 'string' ||
          !schema.parameters || schema.parameters.type !== 'object') {
        throw failure('已审核 DSH 插件工具清单不一致', 'DSH_PLUGIN_SCHEMA_INVALID');
      }
      approved.set(schema.name, schema);
    }
  }
  return approved;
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
  const workbench = workbenchSnapshot(visiblePlan);
  if (options.includeWorkbenchInputSchemas === true) {
    const reviewed = approvedPluginSchemas(options.dshPluginCatalog || [], profile);
    const privateStrings = privatePluginStrings(profile, true);
    for (const panel of workbench.panels) {
      for (const action of panel.actions) {
        const parameters = reviewed.get(action.tool)?.parameters;
        if (parameters && action.tool !== PROXY_TOOL && !getTool(action.tool) && !schemaContainsPrivateValue(parameters, privateStrings)) {
          action.inputSchema = structuredClone(parameters);
        }
      }
    }
  }
  return { botId, profileRevision: profile.revision, dshVersion: profile.dshVersion,
    plugins: profile.plugins.map(plugin => ({ id: plugin.id, version: plugin.version })),
    capabilities: capabilityInventory(profile, plan.allowedTools, plan.capabilities), harnessPlan: visiblePlan, workbench };
}

/** Run DSH scheduling while OpenBot retains the provider transcript and every tool effect. */
async function runDshAgent(options = {}, expectedWorkbench) {
  if (options.extraTools !== undefined) throw failure('DSH 插件工具必须通过受信任插件目录装配', 'DSH_PLUGIN_CATALOG_REQUIRED');
  const botId = resolveBotId(options);
  const rootDir = resolveRuntimeHome(options);
  const flow = options.dshPluginFlow;
  if (flow !== undefined && (!flow || typeof flow.hasPendingActivation !== 'function' || typeof flow.activate !== 'function' ||
      options.instanceId !== undefined || options.context?.instanceId !== undefined || options.context?.orgSpaceId ||
      expectedWorkbench || options.dshExpectedProfileRevision !== undefined)) {
    throw failure('当前 DSH 执行范围不支持本轮插件装配', 'DSH_PLUGIN_FLOW_UNAVAILABLE');
  }
  const epochTimeout = options.dshTimeoutMs ?? 120000;
  if (flow && (!Number.isFinite(epochTimeout) || epochTimeout < 1 || epochTimeout > 3600000)) {
    throw failure('DSH 执行时限无效', 'INVALID_RUN');
  }
  const runtime = await loadRuntime(options);
  // Only the pinned runtime has the reviewed close/bridge/lock settlement
  // contract. A module override with the same version is not that proof.
  const pinnedRuntime = resolveDshCandidateModule(options) === '@openbot/bot-agent-runtime' &&
    runtime.DSH_VERSION === DSH_VERSION && runtime.RUNTIME_VERSION === DSH_RUNTIME_VERSION;
  checkAbort(options.signal);
  let catalog = options.dshPluginCatalog || [];
  const profiles = new runtime.BotProfileStore({ rootDir, pluginCatalog: catalog });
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
  let approvedSchemas = approvedPluginSchemas(catalog, profile);
  let policy, pluginSchemas, activePluginDispatch, allowSchemaAppend = false, rotate = false, nextEpochUnverified = false;
  const deadline = performance.now() + epochTimeout;
  const remainingTime = () => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw failure('DSH 运行已达到本轮时限', 'DSH_TIMEOUT');
    return remaining;
  };
  const originalCalls = new Map();
  let batchOpen = false;
  let fatalError;
  let toolDispatchEntered = false, canceledRuntimeError, outputLimitRuntimeError;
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
      const approved = approvedSchemas.get(tool.name);
      if (approved && !isDeepStrictEqual({ name: tool.name, description: tool.description || '', parameters: tool.parameters }, approved)) {
        throw failure('DSH 插件实际工具定义与已审核版本不一致，请停用或核对该插件', 'DSH_PLUGIN_SCHEMA_CHANGED');
      }
      if (schemaContainsPrivateValue(tool.parameters, privateStrings)) {
        // Defaults, enums and consts affect validation. Reject private data
        // rather than replacing it and silently changing the tool contract.
        throw failure('DSH 插件参数 Schema 含有私密资料，未发送给模型', 'DSH_PLUGIN_SCHEMA_PRIVATE');
      }
      seen.add(tool.name);
      definitions.push({ name: tool.name, description: tool.description || '', parameters: tool.parameters });
    }
    const missing = [...selected].filter(name => !seen.has(name));
    if (missing.length) throw failure(missing.some(name => approvedSchemas.has(name))
      ? '已审核的 DSH 插件工具未能加载，请停用或核对该插件'
      : 'DSH 插件工具清单与 Profile 能力不一致', 'DSH_PLUGIN_SCHEMA_INVALID');
    definitions.sort((a, b) => a.name.localeCompare(b.name));
    const extraTools = definitions.map(definition => ({ name: definition.name,
      title: scrubPluginData(profile.capabilities.find(capability => capability.tools.includes(definition.name))?.title || definition.name, privateStrings),
      desc: scrubPluginData(definition.description, privateStrings), risk: catalog.some(plugin =>
        profile.plugins.some(selectedPlugin => selectedPlugin.id === plugin.id)
        && plugin.capabilities?.some(capability => capability.tools?.includes(definition.name) &&
          (plugin.risk === RISK.danger || capability.risk === RISK.danger))) ? RISK.danger : RISK.confirm,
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
    const signature = new Map(extraTools.map(({ name, title, desc, risk, params }) =>
      [name, JSON.stringify({ title, desc, risk, params })]));
    if (!policy) policy = createToolPolicy({ ...options, extraTools, signal });
    else {
      const changed = [...pluginSchemas].some(([name, original]) => signature.get(name) !== original);
      if (changed || (!allowSchemaAppend && signature.size !== pluginSchemas.size)) {
        throw failure('执行中的 DSH 插件工具清单已变化', 'DSH_PLUGIN_SCHEMA_CHANGED');
      }
      if (allowSchemaAppend) policy.appendExtraTools(extraTools.filter(tool => !pluginSchemas.has(tool.name)));
    }
    pluginSchemas = signature;
    allowSchemaAppend = false;
    nextEpochUnverified = false;
  };

  const callModel = request => withRuntimeSignal(request.signal, async () => {
    try {
      await toolQueue;
      if (fatalError) throw fatalError;
      checkAbort(signal);
      await assertCanonicalCurrent();
      initializePolicy(request.tools);
      const completedBatch = batchOpen;
      if (completedBatch) { policy.finishBatch(); batchOpen = false; }
      if (policy.stop !== 'done') return { content: policy.text || '本轮执行已停止。', tool_calls: [] };
      if (flow && completedBatch && flow.hasPendingActivation() === true) {
        if (originalCalls.size) throw failure('DSH 尚有未完成的工具调用', 'DSH_TOOL_CONTEXT_INVALID');
        rotate = true;
        // Ends only the immutable DSH child. Never add this marker to the
        // provider transcript or count it as a provider reply.
        return { content: 'Bot Studio 插件装配交接。', tool_calls: [] };
      }
      if (rotate) throw failure('DSH 子进程未按装配交接结束', 'DSH_PLUGIN_FLOW_INVALID');
      await policy.beforeModel();
      await assertCanonicalCurrent();
      checkAbort(signal);
      const response = await bounded(childSignal => options.callModel({
        messages: policy.messages.slice(), tools: policy.schemas, signal: childSignal
      }), request.signal ? AbortSignal.any([request.signal, signal]) : signal, policy.modelTimeoutMs, '模型调用', options.trackDependency);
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

  const executeTool = request => {
    // Monotonic, before any queue/approval/dispatch: cancellation after a tool
    // was entered cannot prove that the outside world was left unchanged.
    toolDispatchEntered = true;
    return withRuntimeSignal(request.signal, async () => {
      const operation = toolQueue.then(async () => {
        try {
          if (fatalError) throw fatalError;
          checkAbort(signal);
          await assertCanonicalCurrent();
          if (policy.stop !== 'done' || rotate) return { content: '本轮执行已停止，未执行后续操作。', isError: true };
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
  };

  try {
    await assertCanonicalCurrent();
    const latestUser = [...(options.messages || [])].reverse().find(message => message.role === 'user');
    const prompt = typeof latestUser?.content === 'string' ? latestUser.content : '执行当前 Bot Studio 用户任务。';
    const sessionIds = [];
    let result, toolCalls = 0, pluginCalls = 0, schedulerModelCalls = 0;
    let allowedTools = normalizedAllowedTools(options.allowedTools);
    for (;;) {
      try {
        if (typeof options.onExecutionBoundary === 'function') await options.onExecutionBoundary({ kind: 'harness-start' });
        result = await runtime.runDshProfile({ profile, harnessPlan, prompt, signal, callModel, executeTool, nodeExecutable: options.dshNodeExecutable,
          tools: [{ type: 'function', function: { name: PROXY_TOOL, description: 'Execute one already-resolved Bot Studio policy call.',
            parameters: { type: 'object', properties: {}, additionalProperties: false } } }],
          ...(flow ? { timeoutMs: remainingTime() } : Number.isFinite(options.dshTimeoutMs) ? { timeoutMs: options.dshTimeoutMs } : {}) });
      } catch (error) {
        // The pinned runtime rejects only after physical cleanup. Preserve
        // that exact error so a later cleanup error cannot inherit its proof.
        if (pinnedRuntime && error?.code === 'ABORTED' && options.signal?.aborted &&
            !toolDispatchEntered && !rotate && !nextEpochUnverified) canceledRuntimeError = error;
        if (pinnedRuntime && (error?.code === 'ABORTED' || error === fatalError) && isModelOutputLimit(fatalError) &&
            !options.signal?.aborted && !toolDispatchEntered &&
            !rotate && !nextEpochUnverified) outputLimitRuntimeError = error;
        throw error;
      } finally {
        clearManagedBundleLinks(profile);
      }
      // Runtime resolves after closing the DSH process and clearing its lock.
      await toolQueue;
      if (fatalError) throw fatalError;
      checkAbort(signal);
      await assertCanonicalCurrent();
      if (!policy) throw failure('DSH 未启动模型调度', 'DSH_MODEL_NOT_STARTED');
      if (batchOpen) { policy.finishBatch(); batchOpen = false; }
      sessionIds.push(result.sessionId);
      schedulerModelCalls += result.modelCalls;
      toolCalls += result.toolCalls;
      pluginCalls += result.pluginCalls;
      if (!rotate) break;
      if (sessionIds.length > MAX_PLUGIN_ACTIVATIONS) throw failure('已达到本轮插件装配次数上限', 'DSH_PLUGIN_FLOW_LIMIT');
      if (result.profileRevision !== profile.revision || originalCalls.size || policy.stop !== 'done') {
        throw failure('DSH 插件装配交接未确认', 'DSH_PLUGIN_FLOW_INVALID');
      }
      const activation = await bounded(childSignal => flow.activate({ profileRevision: profile.revision, signal: childSignal }),
        signal, remainingTime(), '装配 DSH 插件', options.trackDependency);
      checkAbort(signal);
      if (!activation || !Array.isArray(activation.catalog) || !Array.isArray(activation.allowedTools) ||
          !/^[a-f0-9]{64}$/.test(activation.profileRevision || '') || activation.profileRevision === profile.revision) {
        throw failure('未确认新 DSH 插件配置', 'DSH_PLUGIN_FLOW_INVALID');
      }
      nextEpochUnverified = true;
      const nextCatalog = structuredClone(activation.catalog);
      const nextProfile = await new runtime.BotProfileStore({ rootDir, pluginCatalog: nextCatalog }).get(botId);
      checkAbort(signal);
      const priorTools = new Set(profile.allowedTools);
      const added = nextProfile.allowedTools.filter(name => !priorTools.has(name));
      const enabled = nextProfile.plugins.filter(current => !profile.plugins.some(previous => previous.id === current.id));
      const newTools = new Set(enabled.flatMap(plugin => plugin.capabilities.flatMap(capability => capability.tools)));
      if (nextProfile.revision !== activation.profileRevision ||
          !isDeepStrictEqual([...activation.allowedTools].sort(), [...nextProfile.allowedTools].sort()) ||
          enabled.length !== 1 ||
          !profile.plugins.every(previous => nextProfile.plugins.some(current => isDeepStrictEqual(current, previous))) ||
          !profile.configuration.plugins.every(previous => nextProfile.configuration.plugins.some(current =>
            isDeepStrictEqual(current, previous) || previous.id === enabled[0]?.id && previous.enabled === false && current.enabled === true &&
              isDeepStrictEqual(current, { ...previous, enabled: true }))) ||
          !nextProfile.configuration.plugins.every(current => current.id === enabled[0]?.id ||
            profile.configuration.plugins.some(previous => previous.id === current.id)) ||
          !isDeepStrictEqual(nextProfile.configuration.workbench, profile.configuration.workbench) ||
          !isDeepStrictEqual(nextProfile.configuration.specialization, profile.configuration.specialization) ||
          !added.length || added.some(name => !newTools.has(name) || name === PROXY_TOOL || getTool(name))) {
        throw failure('新 DSH 插件配置超出已确认的追加范围', 'DSH_PLUGIN_FLOW_INVALID');
      }
      if (allowedTools) allowedTools = [...new Set([...allowedTools, ...added])];
      const nextPlan = createTaskPlan(runtime, nextProfile, { ...options, allowedTools });
      if (!harnessPlan.allowedTools.every(name => nextPlan.allowedTools.includes(name)) ||
          !added.every(name => nextPlan.allowedTools.includes(name))) {
        throw failure('DSH 插件装配与当前任务能力不一致', 'DSH_PLUGIN_FLOW_INVALID');
      }
      privateStrings.push(...privatePluginStrings(nextProfile));
      approvedSchemas = approvedPluginSchemas(nextCatalog, nextProfile);
      catalog = nextCatalog;
      profile = nextProfile;
      harnessPlan = nextPlan;
      allowSchemaAppend = true;
      rotate = false;
    }
    return { ...policy.finish(), dsh: { sessionId: result.sessionId, profileRevision: result.profileRevision,
      ...(flow ? { sessionIds, schedulerModelCalls } : {}),
      ...(instanceId ? { instanceId, canonicalProfileRevision: canonicalProfile.revision, instanceProfileRevision: profile.revision } : {}),
      capabilities: capabilityInventory(profile, harnessPlan.allowedTools, harnessPlan.capabilities), harnessPlan: publicHarnessPlan(profile, harnessPlan),
      workbench: workbenchSnapshot(harnessPlan), modelCalls: flow ? policy.steps : result.modelCalls, toolCalls, pluginCalls } };
  } catch (error) {
    const original = error?.code === 'RUNTIME_CLEANUP_FAILED'
      ? failure('DSH 子进程退出未确认，已保留运行锁', 'AGENT_CLEANUP_FAILED')
      : fatalError || (options.signal?.aborted ? failure('已取消', 'ABORTED') : error);
    const note = nextEpochUnverified && original?.code !== 'AGENT_CLEANUP_FAILED'
      ? ' 插件绑定已写入，本轮未确认加载；请在该 Bot 的能力面板核对绑定，必要时停用后重试。' : '';
    const message = scrubPluginData((original?.message || String(original)) + note, privateStrings);
    const finalError = failure(policy ? policy.publicText(message) : message,
      typeof original?.code === 'string' ? scrubPluginData(original.code, privateStrings) : 'DSH_RUNTIME_ERROR');
    if (typeof original?.name === 'string') finalError.name = scrubPluginData(original.name, privateStrings);
    if (original?.actionApplied === true) finalError.actionApplied = true;
    policy?.finish(finalError);
    const reported = policy ? policy.publicError(finalError) : finalError;
    // Attach trusted evidence after publicError strips private/custom fields.
    // ExecutorService must still drain the actual model dependency before it
    // accepts this; an abort alone never proves an effect did not happen.
    if (canceledRuntimeError && error === canceledRuntimeError && reported.code === 'ABORTED' && original?.actionApplied !== true) {
      reported.outcomeUnknown = false;
      verifiedCancellations.set(reported, options.executorSignal || options.signal);
    }
    if (outputLimitRuntimeError && error === outputLimitRuntimeError && reported.code === 'MODEL_OUTPUT_LIMIT' &&
        !options.signal?.aborted && !toolDispatchEntered && original?.actionApplied !== true) {
      verifiedOutputLimits.set(reported, { signal: options.executorSignal || options.signal, original });
    }
    if (!options.signal?.aborted && !toolDispatchEntered && original?.actionApplied !== true &&
        reported.code !== 'AGENT_CLEANUP_FAILED' && reported.code !== 'ABORTED') {
      verifiedZeroEffectErrors.set(reported, { signal: options.executorSignal || options.signal, original });
    }
    throw reported;
  }
}

/** Run one Goal scheduling turn without importing any existing Bot profile. */
async function runIsolatedGoalDshProfile({ botId, dshRuntimeRoot, dshNodeExecutable, prompt, signal, callModel, executeTool }) {
  const root = resolveRuntimeHome({ dshRuntimeRoot });
  if (!validBotId(botId) || !dshRuntimeRoot) throw failure('Goal DSH 需要独立运行目录和执行者身份。', 'GOAL_DSH_PROFILE_INVALID');
  checkAbort(signal);
  const parent = path.dirname(root);
  if (!fs.lstatSync(parent).isDirectory() || fs.realpathSync(parent) !== parent) {
    throw failure('Goal DSH 运行目录的上级目录不可核对。', 'GOAL_DSH_PROFILE_INVALID');
  }
  try { fs.mkdirSync(root, { mode: 0o700 }); }
  catch (error) { if (error?.code !== 'EEXIST') throw error; }
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || fs.realpathSync(root) !== root || (rootStat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && rootStat.uid !== process.getuid())) {
    throw failure('Goal DSH 运行目录必须由当前用户独立持有。', 'GOAL_DSH_PROFILE_INVALID');
  }
  const privateRoot = fs.mkdtempSync(path.join(root, 'goal-'));
  let entered = false, settled = false;
  try {
    const runtime = await loadDshRuntimeCompat({ dshRuntimeModule: '@openbot/bot-agent-runtime' });
    const store = new runtime.BotProfileStore({ rootDir: privateRoot, pluginCatalog: [] });
    const profile = await store.configure({ botId, plugins: [], capabilityIds: [] });
    const harnessPlan = createTaskPlan(runtime, profile, { allowedTools: [], dshCapabilityIds: [] });
    if (profile.plugins.length || harnessPlan.allowedTools.length || harnessPlan.capabilities.length) {
      throw failure('Goal DSH 私有 Profile 不允许预装工具。', 'GOAL_DSH_PROFILE_INVALID');
    }
    checkAbort(signal);
    const lifecycle = [];
    let callbackFailure;
    const failOnce = operation => async request => {
      if (callbackFailure) throw callbackFailure;
      try { return await operation(request); }
      catch (error) { callbackFailure ??= error; throw error; }
    };
    entered = true;
    const result = await runtime.runDshProfile({ profile, harnessPlan, prompt, signal,
      callModel: failOnce(callModel), executeTool: failOnce(executeTool),
      onEvent: event => {
        if (event?.type === 'runtime-started' || event?.type === 'runtime-completed') lifecycle.push(event);
      },
      tools: [{ type: 'function', function: { name: PROXY_TOOL, description: 'Run the Goal host-approved artifact call.',
        parameters: { type: 'object', properties: {}, additionalProperties: false } } }],
      nodeExecutable: dshNodeExecutable ?? require('./dsh-module').resolveDshNodeExecutable(), timeoutMs: 120000 });
    checkAbort(signal);
    const [start, terminal] = lifecycle;
    if (lifecycle.length !== 2 || start?.type !== 'runtime-started' || start.botId !== botId ||
        start.profileRevision !== profile.revision || terminal?.type !== 'runtime-completed' || terminal.botId !== botId ||
        typeof terminal.sessionId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,240}$/.test(terminal.sessionId) ||
        terminal.sessionId !== result.sessionId || result.profileRevision !== profile.revision || result.pluginCalls !== 0) {
      throw failure('Goal DSH 终态回执未能核实。', 'GOAL_DSH_TERMINAL_UNKNOWN');
    }
    settled = true;
    return { text: result.text, sessionId: terminal.sessionId, modelCalls: result.modelCalls, toolCalls: result.toolCalls };
  } finally {
    // A failed native cleanup may have retained a run lock. Preserve that
    // private directory until the owning host reconciles the unknown result.
    if (!entered || settled) fs.rmSync(privateRoot, { recursive: true, force: true });
  }
}

module.exports = { runDshAgent, runIsolatedGoalDshProfile, isVerifiedDshCancellation, isVerifiedDshOutputLimit, isVerifiedDshZeroEffectError, inspectDshCapabilities, DSH_VERSION, DSH_RUNTIME_VERSION,
  _dshHost: Object.freeze({ readDshProfileContext, normalizedAllowedTools, workbenchSnapshot }) };
