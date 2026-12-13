'use strict';

const crypto = require('node:crypto');
const { LIMITS, clip, validateAguiExecution } = require('./tasks');
const { validBotId } = require('./persistence');
const { normalizeTaskReceiptMetrics } = require('./task-receipt-metrics');
const COMPLETION_STATUS = ['confirmed', 'unmet', 'unknown', 'not-required'];
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const fail = code => Object.assign(new Error(code), { code });
const digest = text => ({ sha256: crypto.createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) });

// Persisted records and results are data, never getters or class instances.
function plain(value) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && 'value' in Object.getOwnPropertyDescriptor(value, key));
}
function remote(task) { return task.executorKind === 'remote' || task.transport === 'node' || task.remoteExecution !== undefined; }
function localTask(task) {
  if (task?.transport === 'agui' || task?.executorKind === 'agui' || task?.aguiExecution !== undefined) {
    if (task.transport !== 'agui' || task.executorKind !== 'agui' || task.agentId || task.model || task.apiExecution !== undefined) return false;
    try { validateAguiExecution(task.aguiExecution); } catch (_) { return false; }
  }
  return plain(task) && identifier(task.id) && validBotId(task.botId) &&
    (task.runId === undefined || identifier(task.runId)) && ['api', 'cli', 'acp', 'agui', ...(task.agentId === 'codex' ? ['appserver'] : [])].includes(task.transport) && !remote(task);
}
function sync(value) {
  if (value && typeof value.then === 'function') {
    Promise.resolve(value).catch(() => {});
    throw fail('EXECUTOR_TASK_HOST_REQUIRED');
  }
  return value;
}
function saveNow(save) {
  const result = sync(save());
  if (result !== undefined && result !== true && !(plain(result) && result.ok === true)) throw fail('EXECUTOR_TASK_SAVE_FAILED');
}

/** Inside the execution lease, after the host validates delivery. The existing
 * tasks.json is the only result store. Do not announce success until the lease's
 * completed receipt commits and TaskBoard.finish records the terminal status.
 */
function stageExecutorTaskResult(task, result, options = {}) {
  if (!plain(task) || !plain(result) || !plain(options) || typeof options.save !== 'function') throw fail('EXECUTOR_TASK_INVALID');
  // Remote delivery has its own authoritative protocol and remains untouched.
  if (remote(task)) return result;
  const maxOutput = options.maxOutput === undefined ? LIMITS.maxOutput : options.maxOutput;
  if (!localTask(task) || task.status !== 'running' || !Number.isSafeInteger(maxOutput) || maxOutput < 1 || maxOutput > LIMITS.maxOutput ||
      typeof result.text !== 'string' || !result.text.trim()) throw fail('EXECUTOR_TASK_INVALID');
  if (result.completion !== undefined && (!plain(result.completion) || !COMPLETION_STATUS.includes(result.completion.status))) throw fail('EXECUTOR_TASK_INVALID');
  const text = clip(result.text.trim(), maxOutput);
  task.output = text;
  task.chars = text.length;
  task.executorDelivery = { schema: 1, runId: task.runId || task.id, ...digest(text) };
  const supervisedApi = task.supervisionMissionId && task.executorKind === 'api' && task.transport === 'api';
  const measuredCodex = (task.ownerNative?.version === 1 || task.supervisionMissionId) &&
    task.agentId === 'codex' && task.transport === 'appserver';
  if (supervisedApi || measuredCodex) {
    const metrics = normalizeTaskReceiptMetrics(result.taskReceiptMetrics);
    if (metrics) task.taskReceiptMetrics = metrics;
    else delete task.taskReceiptMetrics;
  }
  if (result.completion !== undefined) task.completionStatus = result.completion.status;
  else delete task.completionStatus;
  // Failure (including an async save) must escape into the lease's unknown path.
  saveNow(options.save);
  return { ...result, text };
}

function verifiedExecutorTaskDelivery(task, bot) {
  if (!localTask(task) || typeof task.output !== 'string' || !task.output ||
      task.output !== task.output.trim() || task.output.length > LIMITS.maxOutput + 1 || task.chars !== task.output.length ||
      (task.completionStatus !== undefined && !COMPLETION_STATUS.includes(task.completionStatus))) return false;
  const marker = task.executorDelivery;
  if (!plain(marker) || Object.keys(marker).sort().join(',') !== 'bytes,runId,schema,sha256' || marker.schema !== 1 ||
      marker.runId !== (task.runId || task.id) || !Number.isSafeInteger(marker.bytes) || marker.bytes < 1 ||
      typeof marker.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(marker.sha256)) return false;
  if (!plain(bot) || bot.id !== task.botId || !plain(bot.executorState)) return false;
  const state = bot.executorState, receipt = state.receipt;
  if (state.status !== 'idle' || state.runId !== marker.runId || !plain(receipt) || receipt.runId !== marker.runId ||
      receipt.outcome !== 'completed' || !plain(receipt.output) ||
      Object.keys(receipt.output).sort().join(',') !== 'bytes,sha256') return false;
  const actual = digest(task.output);
  return marker.bytes === actual.bytes && marker.sha256 === actual.sha256 &&
    receipt.output.bytes === actual.bytes && receipt.output.sha256 === actual.sha256;
}

/** After TaskBoard.load, before startup delivery/pump. Reconcile durable proof;
 * never run an executor, synthesize output, or infer completion from idle alone.
 */
function recoverExecutorTaskResults(tasks, options = {}) {
  if (!Array.isArray(tasks) || !plain(options) || typeof options.getBot !== 'function' || typeof options.save !== 'function') throw fail('EXECUTOR_TASK_INVALID');
  const recovered = [];
  for (const task of tasks) {
    if (!localTask(task) || task.status !== 'interrupted') continue;
    if (verifiedExecutorTaskDelivery(task, sync(options.getBot(task.botId)))) recovered.push(task);
  }
  if (!recovered.length) return [];
  const before = recovered.map(task => Object.getOwnPropertyDescriptors(task));
  try {
    for (const task of recovered) {
      task.status = 'done';
      task.error = '';
      delete task.errorCode;
    }
    saveNow(options.save);
  } catch (error) {
    // A failed save cannot make an in-memory task eligible for startup delivery.
    for (let index = 0; index < recovered.length; index++) {
      for (const key of ['status', 'error', 'errorCode']) {
        if (before[index][key]) Object.defineProperty(recovered[index], key, before[index][key]);
        else delete recovered[index][key];
      }
    }
    throw error;
  }
  return recovered.map(task => task.id);
}

module.exports = { stageExecutorTaskResult, recoverExecutorTaskResults, verifiedExecutorTaskDelivery };
