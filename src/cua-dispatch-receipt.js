'use strict';
const { createHash } = require('node:crypto');
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
function cuaOrigin(task) {
  const o = task.cuaOrigin;
  if (task.executorKind !== 'remote' || task.remoteExecution?.version !== 2 || task.dispatchSource !== 'bot' ||
      !o || Object.keys(o).length !== 5 || ![task.id, task.parentRunId, task.parentTaskId, task.dispatchApprovalId, task.delegatorBotId,
        o.sourceMessageId, o.callId].every(identity) ||
      o.botId !== task.delegatorBotId || o.runId !== task.parentRunId ||
      o.conversationId !== 'chat:' + o.botId || task.conversationId !== o.conversationId ||
      task.id !== task.runId || task.id !== cuaTaskId(task, o.callId)) {
    throw Object.assign(new Error('无法核对原 CUA 派单会话'), { code: 'CUA_ORIGIN_INVALID' });
  }
  return o;
}
function cuaTaskId(task, callId) {
  return 'cua_' + createHash('sha256').update(JSON.stringify([task.delegatorBotId, task.parentRunId, callId])).digest('hex');
}
function formatCuaDelivery(hostId, remoteTaskId, proof) {
  if (!identity(hostId) || !identity(remoteTaskId)) throw new Error('CUA target receipt invalid');
  return '工作站：' + hostId + '\n官方 CUA Driver ' + proof.driverVersion + ' · ' + proof.application + ' / ' + proof.window +
    '\n点击「' + proof.button + '」后重新观察，确认显示「' + proof.observedText + '」。\n节点任务：' + remoteTaskId +
    ' · 观察：' + proof.actionSnapshotId + ' → ' + proof.verificationSnapshotId;
}
module.exports = { cuaOrigin, cuaTaskId, formatCuaDelivery };
