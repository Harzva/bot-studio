'use strict';
// Owner-only facade over the existing TaskBoard, never a second execution queue.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeTaskReceiptMetrics } = require('./task-receipt-metrics');
const { REVIEW_CODE, REVIEW_MESSAGE, needsReview, isUnstarted, projectQueueState } = require('./executor-queue-state');
const PREFIX = 'ownernative_';
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
function owner(principal) {
  if (principal?.kind !== 'owner') fail('CLI_SCOPE_DENIED', '原生工程任务只允许本机 owner。');
}
function workspaceIdentity(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('CLI_WORKSPACE_INVALID', '工程目录必须是已存在的绝对路径。');
  let cwd, stat;
  try { cwd = fs.realpathSync(value); stat = fs.statSync(cwd); }
  catch (_) { fail('CLI_WORKSPACE_INVALID', '工程目录不存在或不可访问。'); }
  if (!stat.isDirectory() || cwd === path.parse(cwd).root) fail('CLI_WORKSPACE_INVALID', '请选择实际工程目录。');
  return { cwd, dev: stat.dev, ino: stat.ino };
}
function bindingIdentity(bot) {
  const binding = bot?.executorBinding;
  if (!bot?.agent?.id || bot.executionLocation && bot.executionLocation !== 'local' || bot.nodeHostId ||
      !binding || binding.executorId !== 'agent:' + bot.agent.id ||
      !['cli', 'acp', 'appserver'].includes(binding.transport) ||
      (bot.agent.transport && bot.agent.transport !== binding.transport) ||
      (bot.agent.model || '') !== (binding.model || '')) {
    fail('CLI_NATIVE_BINDING_REQUIRED', '请选择已保存本机原生执行器绑定的 Bot；API Bot 不会自动切换。');
  }
  return crypto.createHash('sha256').update(JSON.stringify({ agent: bot.agent, binding,
    workspaceBinding: bot.workspaceBinding, settingsRevision: bot.settingsRevision,
    permissionRevision: bot.permissionRevision, executionLocation: bot.executionLocation })).digest('hex');
}
function guardOwnerNativeTask(task, bot) {
  if (!task.id?.startsWith(PREFIX) || !task.ownerNative || task.ownerNative.version !== 1 || task.botId !== bot?.id)
    fail('CLI_NATIVE_TASK_INVALID', '原生任务归属无效。');
  const saved = task.ownerNative, live = workspaceIdentity(saved.workspace.cwd);
  if (live.cwd !== task.cwd || live.cwd !== saved.workspace.cwd || live.dev !== saved.workspace.dev || live.ino !== saved.workspace.ino)
    fail('CLI_WORKSPACE_CHANGED', '工程目录已变化；本任务未继续执行。');
  if (bindingIdentity(bot) !== saved.bindingIdentity || task.agentId !== bot.agent.id ||
      task.transport !== bot.executorBinding.transport || (task.model || '') !== (bot.agent.model || ''))
    fail('EXECUTOR_BINDING_CHANGED', '原生任务的保存绑定已变化。');
}
function workspaceChangesSummary(task) {
  const wc = task?.workspaceChanges;
  if (!wc || !['changed', 'unchanged'].includes(wc.status)) return undefined;
  if (Array.isArray(wc.changes)) {
    return { status: wc.status, changes: wc.changes.slice(0, 20) };
  }
  const changes = [];
  for (const kind of ['added', 'modified', 'deleted']) {
    for (const row of wc.changed?.[kind] || []) {
      if (typeof row?.path !== 'string') continue;
      const hashes = kind === 'modified' ? [row.beforeSha256, row.afterSha256] : [row.sha256];
      changes.push({ kind, name: row.path, ...(hashes.every(h => typeof h === 'string') ? { hashes } : {}) });
    }
  }
  return {
    status: wc.status,
    ...(task.workspaceChangesScope ? { scope: task.workspaceChangesScope } : {}),
    changes: changes.slice(0, 20),
    ...(changes.length > 20 ? { truncated: true } : {}),
  };
}
function taskView(task) {
  // Keep the original terminal uncertainty and pending-save signals visible.
  const unknown = task.completionStatus === 'unknown' || task.resultPending === true || task.status === 'interrupted';
  const status = unknown ? 'unknown' : task.status === 'done' ? 'completed' : task.status;
  const requestId = task.ownerNative?.requestId || task.requestId;
  const workspaceChanges = workspaceChangesSummary(task);
  const metrics = status === 'completed' ? normalizeTaskReceiptMetrics(task.taskReceiptMetrics) : null;
  return { id: task.id, taskBoardId: task.id, botId: task.botId, botName: task.botName,
    ...(requestId ? { requestId } : {}),
    promptPreview: String(task.instruction || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    status, taskBoardStatus: task.status, createdAt: task.createdAt,
    updatedAt: task.endedAt || task.startedAt || task.createdAt,
    authKind: 'owner', executionKind: 'native', agentId: task.agentId,
    transport: task.transport, model: task.model || '', workspace: task.cwd,
    ...(task.ownerNative?.workspace ? { workspaceIdentity: { ...task.ownerNative.workspace } } : {}),
    sessionMode: task.ownerNative?.sessionMode || 'existing-native-task-entry', completionStatus: task.completionStatus || null,
    resultPending: task.resultPending === true,
    errorCode: unknown ? 'CLI_NATIVE_OUTCOME_UNKNOWN' : task.errorCode || null,
    errorMessage: task.error || task.resultError || '',
    result: { text: String(task.output || ''), usage: metrics?.usage || null },
    ...(metrics ? { taskReceiptMetrics: metrics } : {}),
    ...(workspaceChanges ? { workspaceChanges } : {}),
    artifactVerification: 'pending-independent-inspection' };
}
class OwnerNativeBridge {
  constructor({ getBot, board, dispatch, inspectExecutor }) {
    Object.assign(this, { getBot, board, dispatch, inspectExecutor });
  }
  supports(bot) { try { bindingIdentity(bot); return true; } catch (_) { return false; } }
  needsReview(bot) { return needsReview(bot, this.inspectExecutor); }
  available(bot) { return this.supports(bot) && !this.needsReview(bot); }
  view(task) {
    const view = taskView(task);
    if (!isUnstarted(task)) return view;
    let bot;
    try { bot = this.getBot(task.botId); } catch (_) {}
    return projectQueueState(view, bot, this.inspectExecutor);
  }
  owns(id) { return typeof id === 'string' && id.startsWith(PREFIX); }
  submit({ botId, text, workspace, requestId, automation = false }, principal) {
    owner(principal);
    const bot = this.getBot(botId), stamp = bindingIdentity(bot), root = workspaceIdentity(workspace);
    if (typeof text !== 'string' || !text.trim() || text.length > 6000) fail('INVALID_ARGUMENT', '任务文本无效。');
    const hasRequestId = requestId !== undefined;
    if (hasRequestId) {
      if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
        fail('INVALID_ARGUMENT', '原生工程异步请求 ID 必须是 UUID v4。');
      }
      const existing = this.board.list().find(
        t => t && this.owns(t.id) && t.ownerNative && (t.ownerNative.requestId === requestId || t.requestId === requestId)
      );
      if (existing) {
        if (existing.botId === botId && existing.ownerNative.workspace?.cwd === root.cwd &&
            Boolean(existing.ownerNative.automation) === automation &&
            String(existing.instruction || '').trim() === text.trim()) {
          return this.view(existing);
        }
        fail('TASK_REQUEST_CONFLICT', '原请求 ID 已对应其他原生任务，请核对后重试。');
      }
    }
    // Idempotent receipt lookup above stays available even during review.
    if (this.needsReview(bot)) fail(REVIEW_CODE, REVIEW_MESSAGE);
    const id = PREFIX + crypto.randomUUID();
    const result = this.dispatch(
      { botId, instruction: text, ...(hasRequestId ? { requestId } : {}) },
      id,
      {
        version: 1,
        workspace: root,
        bindingIdentity: stamp,
        ...(hasRequestId ? { requestId } : {}),
        ...(automation && hasRequestId ? { automation: true } : {}),
        sessionMode: bot.workspaceBinding ? 'existing-workspace-lane' : 'oneshot'
      }
    );
    if (!result?.ok) fail(result?.code || 'CLI_NATIVE_DISPATCH_FAILED', result?.message || '原生任务未能入队。');
    return this.get(id, principal);
  }
  findByRequestId(requestId, principal) {
    owner(principal);
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return null;
    const task = this.board.list().find(
      t => t && this.owns(t.id) && t.ownerNative && (t.ownerNative.requestId === requestId || t.requestId === requestId)
    );
    return task ? this.view(task) : null;
  }
  get(id, principal) {
    owner(principal);
    const task = this.owns(id) && this.board.get(id);
    if (!task?.ownerNative) fail('CLI_TASK_NOT_FOUND', '没有该 owner 原生任务。');
    return this.view(task);
  }
  list(principal) {
    owner(principal);
    return this.board.list().filter(t => this.owns(t.id) && t.ownerNative).map(task => this.view(task));
  }
  cancel(id, principal) {
    const current = this.get(id, principal);
    if (!['queued', 'running'].includes(current.taskBoardStatus)) return current;
    const result = this.board.cancel(id);
    if (!result?.ok) fail('CLI_NATIVE_CANCEL_FAILED', '取消未能确认，请回查原任务。');
    return this.get(id, principal);
  }
}
module.exports = { OwnerNativeBridge, guardOwnerNativeTask, workspaceIdentity, bindingIdentity, taskView, REQUEST_ID };
