'use strict';
const path = require('path');
const crypto = require('crypto');
const { Supervisor } = require('./supervisor');
const { SupervisorChecks } = require('./supervisor-checks');
const { apiExecutionMode } = require('./delegation');
const { effectiveBotPermissions } = require('./bot-permissions');

function createSupervisorHost({ home, board, store, getState, dispatch, assertOpen, changed, describeExecution = () => null, taskIntegrity = () => ({ reliable: true }), checksEngine }) {
  return new Supervisor({ file: path.join(home, 'supervision.json'), board, dispatch, changed, taskIntegrity,
    checksEngine: checksEngine || new SupervisorChecks({ home }),
    canRetryReview: task => { try { return task.executorKind === 'api' && task.transport === 'api' && apiExecutionMode(task.apiExecution) === 'text'; } catch (_) { return false; } },
    workspace: id => store.ensureWork(id),
    authorize: mission => {
      assertOpen();
      const state = getState(), owner = state.bots.find(b => b.id === mission.supervisorBotId),
        worker = state.bots.find(b => b.id === mission.workerBotId);
      if (!owner || !worker || !effectiveBotPermissions(state, owner).manageBots || owner.toolsEnabled !== true ||
          owner.agent?.id || owner.workspaceBinding || worker.workspaceBinding ||
          worker.executionLocation === 'node' || owner.executionLocation === 'node') {
        throw Object.assign(new Error('监督托管需要本机已开启工具的主API Bot和独立本机执行Bot；空间、原生工作空间绑定及远程入口尚未接入'), { code: 'SUPERVISION_SCOPE_DENIED' });
      }
      const identity = b => ({ id: b.id, agent: b.agent || null, model: b.model || '', providerId: b.providerId || '',
        harness: b.harness || '', permissionRevision: b.permissionRevision || 0, toolsEnabled: b.toolsEnabled === true,
        persona: b.persona || '', executionLocation: b.executionLocation || 'local', execution: describeExecution(b) });
      return crypto.createHash('sha256').update(JSON.stringify([identity(owner), identity(worker)])).digest('hex');
    } });
}
module.exports = { createSupervisorHost };
