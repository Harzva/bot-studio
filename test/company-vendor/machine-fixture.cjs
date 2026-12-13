'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {temporary,openbotRoot}=require('./helpers.cjs');
const {createService}=require('../../vendor/zhitro-wave/src/server.cjs');
const {identityFixture}=require('./identity-fixture.cjs');
const {openPeerAgent}=require('../../vendor/zhitro-wave/src/peer-agent.cjs');
async function machineFixture(t,{agentFetch,dir:requestedDir}={}){
  const dir=requestedDir||temporary();if(requestedDir)fs.mkdirSync(dir,{mode:0o700,recursive:true});
  const agents=[];
  let identity,service,closing;
  function close(){
    if(!closing)closing=(async()=>{
      const failures=[];
      for(const resource of [...agents,service,identity]){
        try{await resource?.close();}catch(error){failures.push(error);}
      }
      if(failures.length)throw new AggregateError(failures,'Machine fixture teardown failed');
    })();
    return closing;
  }
  async function cleanup(){
    try{await close();}
    finally{if(!requestedDir)fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});}
  }
  // A later failure (including a refused writer lock) must not leave an
  // earlier local server running. Keep caller-owned directories intact.
  try{
    identity=await identityFixture(path.join(dir,'identity'));
    service=await createService({dir:path.join(dir,'business'),openbotRoot,identityURL:identity.url});
    const fixture=await configureMachines({dir,identity,service,agents,agentFetch,close});
    if(t)t.after(cleanup);
    return fixture;
  }catch(error){
    try{await cleanup();}
    catch(teardown){throw new AggregateError([error,teardown],'Machine setup and teardown failed');}
    throw error;
  }
}
async function configureMachines({dir,identity,service,agents,agentFetch,close}){
  const people={},secrets={},devices={},members={};let sequence=0;
  async function api(who,group,action,value={},expected=200){
    const mutate=['createTeam','createInvite','acceptInvite','registerDevice','configure','enroll'].includes(action);
    const body={...value,...(mutate?{operationId:value.operationId||'machine_fixture_'+ ++sequence}:{})};
    const response=await fetch(service.url+'/api/'+group+'/'+action,{method:'POST',headers:{authorization:'Bearer '+who.token,'content-type':'application/json'},body:JSON.stringify(body)}),data=await response.json();assert.equal(response.status,expected,JSON.stringify(data));return data;
  }
  for(const name of ['alice','bob','carol','dave'])people[name]=await identity.login(name);
  const teamId=(await api(people.alice,'team','createTeam',{name:'合成机器互联公司'})).result.teamId;
  for(const name of ['bob','carol','dave']){const invite=await api(people.alice,'team','createInvite',{teamId});await api(people[name],'team','acceptInvite',{code:invite.result.code});}
  const state=await api(people.alice,'team','state');for(const row of state.members)members[row.name]=row.id;
  for(const name of Object.keys(people))devices[name]=(await api(people[name],'assets','registerDevice',{teamId,deviceId:name+'_mac',label:name+' Mac',platform:'macOS'})).deviceId;
  const consoleConfig={schema:'openbot.team-console/1',title:'合成团队总控台',stewardName:'管家BOT',workspaceRefs:[{id:'scope-a',name:'业务空间A'},{id:'scope-b',name:'业务空间B'}],pages:{displayEntry:'index.html',adminEntry:'admin.html'}};
  await api(people.alice,'console','configure',{teamId,expectedVersion:0,config:consoleConfig});
  const policy={schema:'openbot.machine-access/1',workspaces:[{id:'scope-a',name:'业务空间A',memberIds:[members.bob,members.carol],leaderMemberIds:[members.bob],deviceIds:[devices.bob,devices.carol]},{id:'scope-b',name:'业务空间B',memberIds:[members.dave],leaderMemberIds:[members.dave],deviceIds:[devices.dave]}],bots:[{id:'status-bot',ownerMemberId:members.bob,workspaceIds:['scope-a'],deviceIds:[devices.carol],capabilities:['device.status']},{id:'reader-bot',ownerMemberId:members.bob,workspaceIds:['scope-a'],deviceIds:[devices.carol],capabilities:['files.read']}]};
  await api(people.alice,'access','configure',{teamId,expectedVersion:0,policy});
  for(const name of ['bob','carol','dave']){
    const secret=crypto.randomBytes(32).toString('hex');secrets[name]=secret;
    await api(people[name],'access','enroll',{teamId,deviceId:devices[name],enrollment:{enabled:true,secretHash:crypto.createHash('sha256').update(secret).digest('hex'),workspaceIds:[name==='dave'?'scope-b':'scope-a'],capabilities:['device.status','files.list','files.read']}});
  }
  const roots={};for(const name of ['carol','dave']){const root=path.join(dir,name+'-work');fs.mkdirSync(root,{mode:0o700});fs.writeFileSync(path.join(root,'README.md'),'合成公司资料 '+name+'\napi_key="PRIVATE_SHARED_SECRET"\n',{mode:0o600});roots[name]=root;const agent=openPeerAgent({url:service.url,teamId,deviceId:devices[name],secret:secrets[name],shares:[{workspaceId:name==='dave'?'scope-b':'scope-a',root}],...(agentFetch?{fetchImpl:(url,options)=>agentFetch(name,url,options)}:{})});agent.start();agents.push(agent);}
  const request=(actor,target='carol',capability='device.status',args={})=>({teamId,sourceDeviceId:devices[actor],targetDeviceId:devices[target],workspaceId:target==='dave'?'scope-b':'scope-a',capability,args});
  return {dir,identity,service,people,devices,members,policy,consoleConfig,teamId,api,request,agents,roots,secrets,close};
}
module.exports={machineFixture};
