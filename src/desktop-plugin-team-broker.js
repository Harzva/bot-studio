'use strict';

const crypto = require('node:crypto');
const {canonical, validateValue} = require('./desktop-plugin-contract');
const {TEAM_LIMITS} = require('./supervisor-team');

const text = maxLength => ({type:'string', minLength:1, maxLength});
const object = (properties, required = Object.keys(properties)) =>
  ({type:'object', properties, required, additionalProperties:false});
const list = (items, maxItems) => ({type:'array', items, minItems:1, maxItems});
const roster = list(text(80), TEAM_LIMITS.maxMembers);
const offset = {type:'integer', minimum:0, maximum:1000000};
const schemas = {
  directory: object({memberOffset:offset, missionOffset:offset}, []),
  inspect: object({missionId:text(80), offset}, ['missionId']),
  start: object({operationId:text(64), spec:object({
    objective:text(1500), criteria:list(text(300),10), plannerBotIds:roster, workerBotIds:roster,
    maxRounds:{type:'integer', minimum:1, maximum:TEAM_LIMITS.maxRounds}
  }, ['objective','criteria','plannerBotIds','workerBotIds'])}),
  stop: object({missionId:text(80)})
};
const capability = {directory:'team-planner.read', inspect:'team-planner.read', start:'team-planner.dispatch', stop:'team-planner.stop'};
const reject = message => Object.assign(new Error(message), {code:'TEAM_PLANNER_DENIED'});
const summarize = ({id, status, objective, reason, stage, round, maxRounds, updatedAt}) =>
  ({id, status, objective:objective.slice(0,240), reason:String(reason || '').slice(0,300), stage, round, maxRounds, updatedAt});
const next = (values, at, size) => at + size < values.length ? at + size : null;

// This adapter never accepts a grant or a receipt from the worker. Only the
// host can resolve, confirm, persist and resume an exact mission.
function createTeamBroker({resolveScope, getSupervisor, approveTeam, assertOpen = () => {}}) {
  if (![resolveScope, getSupervisor, approveTeam].every(fn => typeof fn === 'function'))
    throw new TypeError('Missing team authorization surface');
  async function execute(method, raw, ctx) {
    const input = validateValue(schemas[method], raw);
    const lead = ctx?.scope?.botId;
    const supervisor = getSupervisor();
    function check() {
      assertOpen();
      ctx?.signal?.throwIfAborted();
      if (!lead || !supervisor || supervisor !== getSupervisor() || ctx.pluginId !== 'team-planner' ||
          ctx.contributionId !== 'team-planner.' + method || typeof ctx.claimApprovedInput !== 'function' ||
          typeof ctx.assertCurrent !== 'function' || canonical(resolveScope(lead)) !== canonical(ctx.scope))
        throw reject('当前团队授权或 Bot 范围已变化');
      ctx.assertCurrent();
    }
    check();
    ctx.claimApprovedInput(input);
    if (method === 'directory') {
      const directory = supervisor.teamDirectory();
      const members = directory.members.filter(member => member.canExecute);
      const missions = directory.missions.filter(m => m.planners[0].id === lead);
      const {memberOffset:a = 0, missionOffset:b = 0} = input;
      return {lead, limits:directory.limits, members:members.slice(a,a+24), missions:missions.slice(b,b+8).map(summarize),
        nextMemberOffset:next(members,a,24), nextMissionOffset:next(missions,b,8)};
    }
    if (method === 'start') {
      if (input.spec.plannerBotIds[0] !== lead || !/^[A-Za-z0-9_-]{16,64}$/.test(input.operationId))
        throw reject('当前 Bot 必须是第一位规划成员，并提供此次操作的唯一标识');
      const preview = supervisor.previewTeam(input.spec);
      const approvalId = 'team_' + crypto.createHash('sha256').update(canonical([lead,input.operationId])).digest('hex');
      const {digest} = preview;
      if (await approveTeam(preview, ctx.signal) !== true) throw reject('未批准任务编排');
      check();
      // startTeam repeats the authority and model checks and deduplicates
      // the operation against its durable ledger before scheduling work.
      return summarize(supervisor.startTeam(input.spec, {digest, approvalId}));
    }
    const mission = supervisor.get(input.missionId);
    if (!mission?.team || mission.supervisorBotId !== lead) throw reject('当前 Bot 没有此团队任务');
    if (method === 'stop') return summarize(supervisor.teamView(supervisor.stopAsUser(mission.id)));
    const view = supervisor.teamView(mission);
    const at = input.offset || 0;
    return {...view, tasks:view.tasks.slice(at,at+12), nextOffset:next(view.tasks,at,12)};
  }
  return Object.fromEntries(Object.entries(schemas).map(([method,input]) => ['team-planner.'+method, {
    input, capability:capability[method], output:object({json:text(65536)}),
    async invoke(raw,ctx) { return {json:JSON.stringify(await execute(method,raw,ctx))}; }
  }]));
}
module.exports = {createTeamBroker, schemas, capability};
