'use strict';
// OpenBot owns the durable assignment. Drivers receive one bounded
// task; credentials and endpoint details never enter the persisted descriptor.
const crypto = require('crypto');
const { fingerprint } = require('./agent-health');
const { validBotId } = require('./persistence');
const directoryContext = require('./bot-directory-context');
const { instanceIdOf } = require('./task-instance');
const { DEFAULT_TIMEOUT_MS } = require('./llm');

// Match the existing general text executor's bounded output allowance. Screen
// turns retain their prior smaller per-step allowance. Never retry on exhaustion.
const API_TEXT_MAX_TOKENS = 16384;
function remainingTextBudget(task, now = Date.now()) {
  const requested = Number(task.timeoutMs);
  const total = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_TIMEOUT_MS;
  const started = Number.isFinite(task.startedAt) && task.startedAt > 0 ? task.startedAt : now;
  const remaining = Math.floor(total - Math.max(0, now - started));
  if (remaining < 1) fail('任务原执行期限已到；本次未启动模型，结果请回查。', 'TIMEOUT');
  return Math.min(remaining, DEFAULT_TIMEOUT_MS);
}

const FIELDS = ['version', 'kind', 'botId', 'providerId', 'model', 'harness', 'engineVersion', 'adapterVersion', 'temperature', 'fingerprint'];
const BROWSER_FIELDS = [...FIELDS, 'mode', 'screenDriverId'];
const DESKTOP_TOOLS = Object.freeze(['desktop_open', 'desktop_launch', 'screen_capture', 'screen_click', 'screen_type', 'screen_key', 'screen_scroll']);
const BROWSER_TOOLS = Object.freeze(['screen_ocr', 'screen_open', 'screen_capture', 'screen_click', 'screen_type', 'screen_key', 'screen_scroll',
  'browser_snapshot', 'browser_click', 'browser_fill', 'browser_select', 'browser_wait',
  'browser_tabs', 'browser_tab', 'browser_dialog', 'browser_files', 'browser_upload']);
function isReadOnlyBrowserResult(output, completion, actionState) {
  return completion?.status === 'not-required' && actionState?.reservations?.length === 0 &&
    Array.isArray(output?.calls) && output.calls.every(call => call.ok === true &&
      ['screen_open', 'screen_capture', 'screen_ocr', 'browser_snapshot', 'browser_tabs', 'browser_files', 'browser_wait'].includes(call.name));
}
function fail(message, code) { throw Object.assign(new Error(message), { code }); }
function validateApiExecution(value) {
  const fields = value && [2, 3].includes(value.version) ? BROWSER_FIELDS : FIELDS;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      Object.keys(value).some(key => !fields.includes(key)) || ![1, 2, 3].includes(value.version) || value.kind !== 'api' ||
      !validBotId(value.botId) || typeof value.providerId !== 'string' || value.providerId.length > 160 ||
      typeof value.model !== 'string' || !value.model.trim() || value.model === 'custom' || value.model.length > 160 ||
      !['pi', 'legacy', 'dsh'].includes(value.harness) || typeof value.engineVersion !== 'string' || !value.engineVersion || value.engineVersion.length > 160 ||
      typeof value.adapterVersion !== 'string' || !value.adapterVersion || value.adapterVersion.length > 160 ||
      !(value.temperature === null || Number.isFinite(value.temperature)) || !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
      (value.version >= 2 && (value.mode !== (value.version === 3 ? 'desktop' : 'browser') || typeof value.screenDriverId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value.screenDriverId)))) {
    fail('API派单的执行配置无效，未启动模型', 'INVALID_API_TASK');
  }
  return Object.fromEntries(fields.map(key => [key, value[key]]));
}
function apiExecutionMode(value) { const plan = validateApiExecution(value); return plan.version >= 2 ? plan.mode : 'text'; }
/** Trusted TaskBoard constructor policy; raw task flags never enable a lane. */
function apiTextConcurrencyKey(task) {
  const fallback = 'bot:' + (task && task.botId);
  try {
    const descriptor = validateApiExecution(task.apiExecution);
    if (task.executorKind !== 'api' || task.transport !== 'api' || task.agentId || task.botId !== descriptor.botId ||
        task.model !== descriptor.model || task.screenDriverId !== undefined || descriptor.version !== 1 ||
        !['pi', 'dsh'].includes(descriptor.harness)) return fallback;
    const driver = require('./agent-driver').describeAgentDriver(descriptor.harness);
    if (descriptor.engineVersion !== driver.version || descriptor.adapterVersion !== driver.adapterVersion) return fallback;
    return 'instance:' + instanceIdOf(task);
  } catch (_) { return fallback; }
}
function validateApiResult(result, mode = 'text', textTools = []) {
  if (!['text', 'browser', 'desktop'].includes(mode) || !result ||
      !(mode !== 'text' ? ['done', 'task-complete'].includes(result.stop) : result.stop === 'done') ||
      !Array.isArray(result.calls) || result.calls.some(call => !call ||
        !(mode === 'desktop' ? DESKTOP_TOOLS : mode === 'browser' ? BROWSER_TOOLS : textTools).includes(call.name)) ||
      typeof result.text !== 'string' || !result.text.trim()) {
    fail('API派单未完成有效交付，未将计划当作成功', 'API_TASK_INCOMPLETE');
  }
  return { ...result, text: result.text.trim() };
}
function planApiDispatch(bot, api, driver, options = {}) {
  const mode = options.mode === undefined ? 'text' : options.mode;
  if (!['text', 'browser', 'desktop'].includes(mode)) fail('API派单模式无效', 'INVALID_API_TASK');
  if (!bot || !validBotId(bot.id) || (bot.agent && bot.agent.id) || !api || typeof api.apiKey !== 'string' || !api.apiKey ||
      typeof api.baseUrl !== 'string' || !api.baseUrl || typeof api.model !== 'string' || !api.model.trim() || api.model === 'custom') {
    fail('接收Bot的API模型或凭据未配置，未派发任务', 'API_TASK_NOT_CONFIGURED');
  }
  if (mode !== 'text' && bot.toolsEnabled !== true) fail('接收Bot尚未开启工具，不能派发浏览器任务', 'BROWSER_TOOLS_DISABLED');
  if (mode === 'desktop' && (bot.desktopEnabled !== true || options.screenDriverId !== 'linux-desktop')) fail('接收Bot尚未获得云桌面权限或桌面目标无效', 'DESKTOP_PERMISSION_DENIED');
  const temperature = Number.isFinite(api.temperature) ? api.temperature : null;
  const identity = { harness: driver.id, engineVersion: driver.version, adapterVersion: driver.adapterVersion,
    providerId: typeof api.providerId === 'string' ? api.providerId : (bot.providerId || ''), baseUrl: api.baseUrl, model: api.model, apiKey: api.apiKey };
  const parts = [bot.id, fingerprint(identity), temperature];
  if (mode !== 'text') parts.push(mode, true, options.screenDriverId);
  const stamp = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const apiExecution = validateApiExecution({ version: mode === 'desktop' ? 3 : mode === 'browser' ? 2 : 1, kind: 'api', botId: bot.id, providerId: identity.providerId,
    model: api.model, harness: driver.id, engineVersion: driver.version, adapterVersion: driver.adapterVersion, temperature, fingerprint: stamp,
    ...(mode !== 'text' ? { mode, screenDriverId: options.screenDriverId } : {}) });
  return { executorKind: 'api', agentId: '', agentName: driver.name + ' · API', model: api.model, transport: 'api', apiExecution,
    ...(mode !== 'text' ? { screenDriverId: apiExecution.screenDriverId } : {}) };
}
function resolveApiDispatch(task, bot, api, driver) {
  const saved = validateApiExecution(task && task.apiExecution);
  const mode = apiExecutionMode(saved);
  if (task.executorKind !== 'api' || task.transport !== 'api' || task.agentId || task.botId !== saved.botId || task.model !== saved.model ||
      (mode !== 'text' ? task.screenDriverId !== saved.screenDriverId : task.screenDriverId !== undefined)) {
    fail('API派单的执行归属无效，未启动模型', 'INVALID_API_TASK');
  }
  let current;
  try { current = planApiDispatch(bot, api, driver, { mode, screenDriverId: saved.screenDriverId }).apiExecution; }
  catch (_) { fail('接收Bot的执行配置已变化，请核对后重新派单', 'API_TASK_CONFIG_CHANGED'); }
  if (Object.keys(saved).some(key => saved[key] !== current[key])) fail('接收Bot的执行配置已变化，请核对后重新派单', 'API_TASK_CONFIG_CHANGED');
  return { apiKey: api.apiKey, baseUrl: api.baseUrl, model: api.model, temperature: api.temperature, providerId: current.providerId };
}
function check(signal) { if (signal && signal.aborted) fail('派单已停止', 'ABORTED'); }
async function runApiDispatch(task, context, { api, driver, executionHost, llm, beforeModel, runBrowserTask, runDesktopTask, modelContext, consult }) {
  const signal = context && context.signal;
  check(signal);
  // Resolve is still required by the host immediately before this call. This
  // guard also rejects malformed/raw tasks before reaching the model adapter.
  const descriptor = validateApiExecution(task.apiExecution);
  if (task.executorKind !== 'api' || task.transport !== 'api' || descriptor.botId !== task.botId ||
      descriptor.harness !== driver.id || descriptor.model !== api.model) fail('API派单的执行归属无效', 'INVALID_API_TASK');
  const mode = apiExecutionMode(descriptor);
  const instanceId = instanceIdOf(task);
  if (context && context.instanceId !== undefined && context.instanceId !== instanceId) fail('任务执行实例归属无效', 'INVALID_TASK_INSTANCE');
  const fixed = resolveApiDispatch(task, { id: task.botId, providerId: descriptor.providerId,
    ...(mode !== 'text' ? { toolsEnabled: true, ...(mode === 'desktop' ? { desktopEnabled: true } : {}) } : {}) }, api, driver);
  const textBudgetMs = mode === 'text' ? remainingTextBudget(task) : null;
  const textDeadline = textBudgetMs === null ? null : Date.now() + textBudgetMs;
  const callModel = ({ messages, tools, signal: requestSignal }) => {
    check(signal); check(requestSignal);
    if (beforeModel !== undefined) {
      if (typeof beforeModel !== 'function') fail('派单执行前检查无效', 'BAD_EXECUTION_GUARD');
      const guarded = beforeModel();
      if (guarded && typeof guarded.then === 'function') fail('派单执行前检查必须同步', 'BAD_EXECUTION_GUARD');
    }
    const contextual = modelContext && modelContext.bot
      ? directoryContext.prepend(messages, modelContext.bot, modelContext.options) : messages;
    // A single text delivery can include complete source files. Align with the
    // general text executor's 16384 cap; length exhaustion stays an error. The
    // same bounded deadline covers driver setup and the actual HTTP response.
    const remainingMs = textDeadline === null ? null : Math.floor(textDeadline - Date.now());
    if (remainingMs !== null && remainingMs < 1) fail('任务模型调用期限已到；本次未发出新的请求。', 'TIMEOUT');
    const pending = llm.chatOnce({ ...fixed, messages: contextual, tools, signal: requestSignal || signal,
      maxTokens: mode === 'text' ? API_TEXT_MAX_TOKENS : 4096,
      ...(remainingMs === null ? {} : { timeoutMs: remainingMs }) });
    context?.trackDependency?.(pending);
    return pending;
  };
  const runScreenTask = mode === 'desktop' ? runDesktopTask : runBrowserTask;
  if (mode !== 'text' && typeof runScreenTask !== 'function') fail('浏览器派单尚未接入执行宿主', 'BROWSER_TASK_NOT_WIRED');
  const canConsult = mode === 'text' && typeof consult === 'function';
  const allowedTools = canConsult ? ['rsi_consult'] : [];
  const result = mode !== 'text' ? await runScreenTask(task, context || {}, { driver, callModel }) : await executionHost.runAgentTask({
    signal, botId: task.botId, instanceId, cwd: task.cwd,
    context: { botId: task.botId, taskId: task.id, instanceId }, allowedTools, maxSteps: canConsult ? 3 : 1,
    ...(canConsult ? { deps: { rsiConsult: consult } } : {}),
    modelTimeoutMs: textBudgetMs,
    messages: [{ role: 'system', content: '你是接收派单的 Bot Studio。只完成这份任务书中的分析、写作或文字工作。' +
      (canConsult ? '拿不准经验或 RSI 判断时，可以使用只读 rsi_consult 询问。' : '本轮没有工具。') +
      '不能浏览网页、读取或写入文件、操作屏幕、派发任务或修改状态。' +
      '只返回可交付的文本；由宿主保存结果。不要把计划、猜测或不存在的文件称为已执行。' },
      { role: 'user', content: String(task.prompt || '') }],
    callModel, ...(context?.trackDependency ? { trackDependency: context.trackDependency } : {})
  }, driver.id, { hostId: task.hostId });
  check(signal);
  return { ...validateApiResult(result, mode, allowedTools), model: fixed.model };
}
module.exports = { isReadOnlyBrowserResult, planApiDispatch, resolveApiDispatch, runApiDispatch, validateApiExecution, validateApiResult, apiExecutionMode, apiTextConcurrencyKey, BROWSER_TOOLS, DESKTOP_TOOLS };
