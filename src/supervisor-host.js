'use strict';
const path = require('path');
const crypto = require('crypto');
const { Supervisor } = require('./supervisor');
const { SupervisorChecks } = require('./supervisor-checks');
const { apiExecutionMode } = require('./delegation');

function createSupervisorHost({ home, board, store, getState, dispatch, assertOpen, changed, describeExecution = () => null, canRetryReadOnly, taskIntegrity = () => ({ reliable: true }), checksEngine, authority }) {
  const identity = (bot, execution = describeExecution(bot)) => ({ id: bot.id, agent: bot.agent || null, model: bot.model || '',
    providerId: bot.providerId || '', supervisionEnabled: bot.supervisionEnabled === true, harness: bot.harness || '',
    permissionRevision: bot.permissionRevision || 0, toolsEnabled: bot.toolsEnabled === true, persona: bot.persona || '',
    executionLocation: bot.executionLocation || 'local', execution });

  function teamMember(botId, planning) {
    const bot = planning ? authority.assertPlanner(botId) : authority.assertWorker(botId);
    if (bot.workspaceInstanceId) throw Object.assign(new Error('工作区实例需要使用本空间的任务授权'), { code: 'SUPERVISION_SCOPE_DENIED' });
    const execution = describeExecution(bot);
    const binding = execution?.binding;
    if (!binding?.executorId || binding.executorId.startsWith('agui:') ||
        (planning && (binding.executorId.startsWith('agent:') || apiExecutionMode(execution.execution?.apiExecution) !== 'text'))) {
      throw Object.assign(new Error(planning ? '规划需要已配置的本机 API 文字 Bot' : '此 Bot 缺少可派单的执行绑定'), { code: 'ORCHESTRATION_BINDING_UNAVAILABLE' });
    }
    return { binding: identity(bot, execution), view: { id: bot.id, name: bot.name || bot.id,
      configuredModel: binding.model || '', harness: binding.executorId, transport: binding.transport || 'api',
      reasoningEffort: bot.agent?.reasoningEffort || '' } };
  }

  function describeTeam(spec) {
    assertOpen();
    const planners = spec.plannerBotIds.map(id => teamMember(id, true));
    const workers = spec.workerBotIds.map(id => teamMember(id, false));
    return { authority: crypto.createHash('sha256').update(JSON.stringify([planners.map(m => m.binding), workers.map(m => m.binding)])).digest('hex'),
      planners: planners.map(m => m.view), workers: workers.map(m => m.view) };
  }

  function listMembers() {
    assertOpen();
    return getState().bots.map(bot => {
      const entry = { id: bot.id, name: bot.name || bot.id, canPlan: false, canExecute: false };
      try { Object.assign(entry, teamMember(bot.id, false).view, { canExecute: true }); }
      catch (_) { entry.reason = '请核对本机 Bot 的执行绑定和所属工作区'; return entry; }
      try { teamMember(bot.id, true); entry.canPlan = true; }
      catch (_) { entry.reason = '规划需要本机 API 文字 Bot'; }
      return entry;
    });
  }

  let service;
  service = new Supervisor({ file: path.join(home, 'supervision.json'), board, dispatch: (req,ctx,owner)=>{
    const mission = service.assertDispatch(req,ctx,owner);
    return dispatch(req,{...ctx,supervisionPermit:authority.issueDispatch(req,ctx,owner,{ team: Boolean(mission.team) })},owner);
  }, changed, taskIntegrity, describeTeam, listMembers,
    checksEngine: checksEngine || new SupervisorChecks({ home }),
    canRetryReview: (task, mission) => { try { return task.executorKind === 'api' && task.transport === 'api' && apiExecutionMode(task.apiExecution) === 'text' &&
      (canRetryReadOnly ? canRetryReadOnly(task, mission) === true : task.completionStatus !== 'unknown'); } catch (_) { return false; } },
    workspace: id => store.ensureWork(id),
    authorize: mission => {
      if (mission.team) return describeTeam(mission).authority;
      assertOpen();
      const state = getState(), owner = state.bots.find(b => b.id === mission.supervisorBotId),
        worker = state.bots.find(b => b.id === mission.workerBotId);
      if(authority){authority.assertOwner(mission.supervisorBotId);authority.assertWorker(mission.workerBotId);}
      if (!authority || !owner || !worker || owner.supervisionEnabled!==true || owner.toolsEnabled !== true ||
          owner.agent?.id || worker.workspaceBinding ||
          worker.executionLocation === 'node' || owner.executionLocation === 'node') {
        throw Object.assign(new Error('监督托管需要本机已开启工具的已明确授权的API Bot和独立本机执行Bot；空间、原生工作空间绑定及远程入口尚未接入'), { code: 'SUPERVISION_SCOPE_DENIED' });
      }
      return crypto.createHash('sha256').update(JSON.stringify([identity(owner), identity(worker)])).digest('hex');
    } });
  return service;
}
module.exports = { createSupervisorHost };
