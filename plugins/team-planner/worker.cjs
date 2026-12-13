'use strict';
const {createHash}=require('node:crypto');
const {normalizeTeamSpec,createTeamStage}=require('./team-policy.cjs');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
exports.createPlugin=()=>({async invoke(method,input,ctx){
 ctx.signal?.throwIfAborted();
 if(['directory','inspect','start','stop'].includes(method)){
  const result=await ctx.call('team-planner.'+method,input);
  ctx.signal.throwIfAborted();
  return JSON.parse(result.json);
 }
 if(method!=='prepare'&&method!=='validate-assignments')throw Error('Unknown Team Planner method');
 const spec=normalizeTeamSpec(input.spec);
 const identity=hash(spec);
 if(method==='prepare'){
  const stage=createTeamStage({...spec,id:'draft-'+identity.slice(0,16),round:1},input.proposals);
  return {spec,draftId:identity,stage:stage.stage,planningRequests:stage.items.map(({botId,instruction})=>({botId,instruction})),authorized:false,dispatched:false,warning:'成员 ID 是用户提交的规划候选。宿主必须重新解析成员、授权和执行器；不是任务或回执。'};
 }
 const a=input.assignments;
 if(!Array.isArray(a)||a.length!==spec.workerBotIds.length||new Set(a.map(x=>x.botId)).size!==a.length||a.some(x=>!spec.workerBotIds.includes(x.botId)||typeof x.instruction!=='string'||!x.instruction.trim()||x.instruction.length>1800))throw Error('每个候选执行者必须有且仅有一项有效任务书');
 return {draftId:identity,assignments:spec.workerBotIds.map(botId=>({botId,instruction:a.find(x=>x.botId===botId).instruction.trim()})),validatedStructure:true,authorized:false,dispatched:false};
}});
