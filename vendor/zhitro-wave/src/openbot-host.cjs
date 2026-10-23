'use strict';
// Explicit read-only source adapters. Never load canonical App or write other worktrees.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fail,id}=require('./protocol.cjs');
function moduleAt(root,relative){
  if(!path.isAbsolute(root||''))fail('ZW_OPENBOT_ROOT_REQUIRED');
  const target=path.join(fs.realpathSync(root),relative);
  if(!fs.statSync(target).isFile())fail('ZW_HOST_MODULE_MISSING');
  return require(target);
}
function authorityFromCore(core){
  return (principal,teamId,departmentId=null)=>{
    id(teamId);if(departmentId)id(departmentId);
    const state=core.dispatch(principal,'state');
    const team=state.teams.find(row=>row.id===teamId);
    const member=state.members.find(row=>row.teamId===teamId&&row.accountId===state.account.id);
    if(!team||!member)fail('ZW_FORBIDDEN',403);
    const department=departmentId&&state.departments.find(row=>row.id===departmentId&&row.teamId===teamId);
    if(departmentId&&!department)fail('ZW_FORBIDDEN',403);
    return {accountId:state.account.id,memberId:member.id,teamId,departmentId,reviewer:team.adminId===state.account.id,
      aclRevision:team.aclRevision,members:state.members.filter(row=>row.teamId===teamId),departmentIds:state.departments.filter(row=>row.teamId===teamId).map(row=>row.id)};
  };
}
function sourceEvidence(root,relatives){return Object.fromEntries(relatives.map(relative=>[relative,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,relative))).digest('hex')]));}
function verifyHostContract(root,expected){
  for(const [relative,digest] of Object.entries(expected||{})){
    if(path.isAbsolute(relative)||relative.split(/[\\/]/).includes('..')||sourceEvidence(root,[relative])[relative]!==digest)fail('ZW_HOST_CONTRACT_CHANGED');
  }
}
async function openTeamCore(root,dir){return moduleAt(root,'src/human-team-core.js').openHumanTeamCore({dir});}
function historyAdapter(root,homes,snapshotRoot){return moduleAt(root,'src/agent-history-adapter.js').createAgentHistoryAdapter({homes,snapshotRoot});}
module.exports={moduleAt,authorityFromCore,sourceEvidence,verifyHostContract,openTeamCore,historyAdapter};
