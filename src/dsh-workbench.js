'use strict';

const { randomUUID } = require('node:crypto');
const { inspectDshCapabilities, runDshAgent } = require('./dsh-agent');
const { checkAbort, failure } = require('./tools');

/** Read a BOT's current native-component workbench without creating its profile. */
async function inspectDshWorkbench(options = {}) {
  checkAbort(options.signal);
  const inventory = await inspectDshCapabilities(options);
  return inventory.workbench;
}

/**
 * Resolve an action from a current server-owned view and execute through the
 * normal OpenBot policy. This path supplies no external model transport.
 */
async function runDshWorkbenchAction(options = {}) {
  checkAbort(options.signal);
  if (typeof options.workbenchRevision !== 'string' || !/^[a-f0-9]{64}$/.test(options.workbenchRevision)) {
    throw failure('工作台操作需要当前修订号', 'DSH_WORKBENCH_REVISION_REQUIRED');
  }
  const view = await inspectDshWorkbench(options);
  if (view.revision !== options.workbenchRevision) throw failure('工作台已变化，请刷新后重新操作', 'DSH_WORKBENCH_STALE');
  const panel = view.panels.find(item => item.id === options.panelId);
  const action = panel?.actions.find(item => item.id === options.actionId);
  if (!action) throw failure('该工作台操作在当前 BOT 或任务范围内不可用', 'DSH_WORKBENCH_ACTION_UNAVAILABLE');
  const expected = { botId: view.botId, profileRevision: view.profileRevision,
    workbenchRevision: view.revision, planRevision: view.planRevision };
  const callId = 'workbench_' + randomUUID();
  let argumentsText;
  try {
    const args = Object.hasOwn(options, 'arguments') ? options.arguments : {};
    argumentsText = typeof args === 'string' ? args : JSON.stringify(args, (_key, value) => {
      if (['undefined', 'function', 'symbol', 'bigint'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) throw new Error('Non-JSON argument');
      return value;
    });
    if (typeof argumentsText !== 'string') throw new Error('Missing serialized argument');
  }
  catch { throw failure('工作台操作参数必须是 JSON', 'BAD_ARGS'); }
  let rounds = 0;
  const result = await runDshAgent({ ...options,
    messages: [{ role: 'user', content: '执行已选定的工作台操作：' + action.title }],
    callModel: async () => {
      if (++rounds === 1) return { tool_calls: [{ id: callId, type: 'function', function: { name: action.tool, arguments: argumentsText } }] };
      return { content: '工作台操作已结束，请以操作结果为准。' };
    }
  }, expected);
  const call = result.calls.find(item => item.id === callId);
  const encoded = result.messages.findLast(item => item.role === 'tool' && item.tool_call_id === callId)?.content;
  let output;
  try { output = JSON.parse(encoded); } catch { /* Missing outcomes remain a failed action. */ }
  const ok = call?.ok === true && output?.ok === true;
  return { ok, botId: view.botId, panelId: panel.id, actionId: action.id,
    profileRevision: view.profileRevision, workbenchRevision: view.revision, planRevision: view.planRevision,
    code: ok ? '' : call?.code || 'DSH_WORKBENCH_ACTION_INCOMPLETE',
    ...(ok ? { data: output.data } : { error: typeof output?.error === 'string' ? output.error : '工作台操作未成功执行' }),
    actionApplied: call?.actionApplied === true, stop: result.stop,
    calls: result.calls, dsh: result.dsh };
}

module.exports = { inspectDshWorkbench, runDshWorkbenchAction };
