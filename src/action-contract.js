'use strict';
const { normalizeContract, normalizeDesktopArtifact, deriveActionContract, derivePostconditions } = require('./action-ledger');

// Trusted task configuration may clarify a complex user request. Where the
// plain user request has an unambiguous tighter cap, the tighter cap wins.
function contractForMessage({ botId, message }) {
  if (!message || message.role !== 'user' || typeof message.text !== 'string') {
    throw Object.assign(new Error('动作约束必须关联保存的用户消息'), { code: 'TASK_SOURCE_REQUIRED' });
  }
  if (message.actionContract === undefined) return deriveActionContract({ botId, message });
  const explicit = normalizeContract(message.actionContract, { botId });
  let inferred;
  try { inferred = deriveActionContract({ botId, message }); }
  catch (error) {
    if (error.code !== 'AMBIGUOUS_ACTION_CONTRACT' || !explicit.rules.length) throw error;
    // Explicit trusted task configuration resolves an ambiguous count.
    for (const condition of derivePostconditions({ botId, message })) {
      if (!explicit.postconditions.some(c => JSON.stringify(c) === JSON.stringify(condition))) explicit.postconditions.push(condition);
    }
    return normalizeContract(explicit, { botId });
  }
  for (const rule of inferred.rules) {
    let target = explicit.rules.find(r => r.screenBotId === rule.screenBotId);
    if (!target) { target = { screenBotId: rule.screenBotId, limits: {} }; explicit.rules.push(target); }
    for (const [type, limit] of Object.entries(rule.limits)) {
      target.limits[type] = Object.hasOwn(target.limits, type) ? Math.min(target.limits[type], limit) : limit;
    }
  }
  for (const condition of inferred.postconditions) {
    if (!explicit.postconditions.some(c => JSON.stringify(c) === JSON.stringify(condition))) explicit.postconditions.push(condition);
  }
  return normalizeContract(explicit, { botId });
}

// A dispatch is an explicitly approved, durable task, not a fabricated user
// message in the worker's conversation. Ignore context and model-supplied caps.
function contractForDispatch(task) {
  const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
  if (!task || !identity(task.id) || typeof task.instruction !== 'string' || !task.instruction.trim() ||
      !['user', 'bot'].includes(task.dispatchSource) ||
      (task.dispatchSource === 'bot' && ![task.dispatchApprovalId, task.parentTaskId, task.parentRunId, task.delegatorBotId].every(identity))) {
    throw Object.assign(new Error('浏览器任务缺少已授权的持久派单来源'), { code: 'TASK_SOURCE_REQUIRED' });
  }
  const contract = deriveActionContract({ botId: task.botId, message: task.instruction });
  if (task.desktopArtifact !== undefined) {
    if (task.dispatchSource !== 'user' || (task.apiExecution?.mode || task.remoteExecution?.apiExecution?.mode) !== 'desktop') {
      throw Object.assign(new Error('桌面文件验收条件只能来自用户的完整桌面派单'), { code: 'BAD_ACTION_CONTRACT' });
    }
    contract.postconditions.push({ screenBotId: task.botId, kind: 'workspace-file-sha256', ...normalizeDesktopArtifact(task.desktopArtifact) });
  }
  return normalizeContract(contract, { botId: task.botId });
}

module.exports = { contractForMessage, contractForDispatch };
