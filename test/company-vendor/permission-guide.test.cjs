'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {machineFixture}=require('./machine-fixture.cjs');
const decision=(guide,deviceId,capability)=>guide.hardware.rows.find(row=>row.deviceId===deviceId).decisions.find(row=>row.capability===capability);
test('permission guide matches actual BOT allow/deny requests without performing reads or storing credentials',async t=>{
  const f=await machineFixture(t),input={teamId:f.teamId,botId:'status-bot',workspaceId:'scope-a'};
  const before=(await f.api(f.people.alice,'assets','audit',{teamId:f.teamId})).events;
  const guide=await f.api(f.people.alice,'access','guide',input);
  assert.equal(guide.schema,'openbot.permission-guide/1');assert.equal(guide.viewerScope,'team');assert.equal(guide.canConfigure,true);assert.equal(guide.selected.ownerRole,'workspace-lead');
  assert.equal(guide.hardware.totalOperations,6);assert.equal(guide.hardware.allowedOperations,1);
  assert.equal(decision(guide,f.devices.carol,'device.status').allowed,true);
  assert.equal(decision(guide,f.devices.carol,'files.read').checks.find(row=>row.code==='bot-capability').allowed,false);
  assert.deepEqual((await f.api(f.people.alice,'assets','audit',{teamId:f.teamId})).events,before);
  assert.doesNotMatch(JSON.stringify(guide),/secretHash|PRIVATE_SHARED_SECRET|README\.md|Bearer /);assert(!JSON.stringify(guide).includes(f.secrets.carol));
  const bot=await f.api(f.people.bob,'access','delegateBot',{teamId:f.teamId,botId:'status-bot'});
  for(const cap of ['device.status','files.list','files.read']){const allowed=decision(guide,f.devices.carol,cap).allowed;await f.api(bot,'peer','read',f.request('bob','carol',cap,cap==='device.status'?{}:{path:'README.md'}),allowed?200:403);}
  const reader=await f.api(f.people.alice,'access','guide',{...input,botId:'reader-bot'});assert.equal(reader.hardware.allowedOperations,1);assert.equal(decision(reader,f.devices.carol,'files.read').allowed,true);assert.equal(decision(reader,f.devices.carol,'device.status').allowed,false);
});
test('guide separates configured grants from current owner, node and console workspace restrictions',async t=>{
  const f=await machineFixture(t),input={teamId:f.teamId,botId:'status-bot',workspaceId:'scope-a'},policy=structuredClone(f.policy);policy.workspaces[0].leaderMemberIds=[];
  await f.api(f.people.alice,'access','configure',{teamId:f.teamId,expectedVersion:1,policy});
  let guide=await f.api(f.people.alice,'access','guide',input);assert.equal(guide.policyVersion,2);assert.deepEqual(guide.selected.configuredCapabilities,['device.status']);assert.equal(guide.hardware.allowedOperations,0);assert.equal(decision(guide,f.devices.carol,'device.status').checks.find(row=>row.code==='owner-scope').allowed,false);
  await f.api(f.people.carol,'access','enroll',{teamId:f.teamId,deviceId:f.devices.carol,enrollment:{enabled:false}});
  guide=await f.api(f.people.alice,'access','guide',input);assert.equal(decision(guide,f.devices.carol,'device.status').checks.find(row=>row.code==='node-enrolled').allowed,false);
  const config=structuredClone(f.consoleConfig);config.workspaceRefs=config.workspaceRefs.filter(row=>row.id!=='scope-a');await f.api(f.people.alice,'console','configure',{teamId:f.teamId,expectedVersion:1,config});
  guide=await f.api(f.people.alice,'access','guide',input);assert.equal(decision(guide,f.devices.carol,'device.status').checks.find(row=>row.code==='workspace-reference').allowed,false);
});
test('guide limits members to own BOTs and visible scopes, rejects injected authority and supports team-bound portal sessions',async t=>{
  const f=await machineFixture(t),{alice,bob,carol}=f.people;
  const own=await f.api(bob,'access','guide',{teamId:f.teamId});assert.equal(own.viewerScope,'own-bots');assert.equal(own.canConfigure,false);assert.equal(own.bots.length,2);assert.deepEqual(own.workspaces.map(row=>row.id),['scope-a']);assert(!JSON.stringify(own).includes(f.devices.dave));
  const none=await f.api(carol,'access','guide',{teamId:f.teamId});assert.deepEqual(none.bots,[]);assert.equal(none.selected,null);assert.deepEqual(none.hardware.rows,[]);
  await f.api(carol,'access','guide',{teamId:f.teamId,botId:'status-bot'},403);await f.api(bob,'access','guide',{teamId:f.teamId,workspaceId:'scope-b'},403);await f.api(bob,'access','guide',{teamId:f.teamId,reviewer:true},400);
  const other=(await f.api(f.people.dave,'team','createTeam',{name:'其他团队'})).result.teamId;await f.api(bob,'access','guide',{teamId:other},403);
  await f.api(alice,'assets','getPermissionGuide',{teamId:f.teamId},404);
  const response=await fetch(f.service.url+'/api/console/session',{method:'POST',headers:{authorization:'Bearer '+bob.token,'content-type':'application/json'},body:JSON.stringify({teamId:f.teamId})}),cookie=response.headers.get('set-cookie').split(';')[0];
  const headers={cookie,origin:f.service.url,'content-type':'application/json'},post=value=>fetch(f.service.url+'/api/access/guide',{method:'POST',headers,body:JSON.stringify(value)});
  assert.equal((await post({teamId:f.teamId})).status,200);assert.equal((await post({teamId:other})).status,403);await f.identity.request('/sign-out',{},bob.token);assert.equal((await post({teamId:f.teamId})).status,401);
});
test('guide follows current administrator transfer rather than treating configured capabilities as inherited authority',async t=>{
  const f=await machineFixture(t),policy=structuredClone(f.policy);policy.bots[0].workspaceIds.push('scope-b');policy.bots[0].deviceIds.push(f.devices.dave);
  await f.api(f.people.alice,'access','configure',{teamId:f.teamId,expectedVersion:1,policy});
  const input={teamId:f.teamId,botId:'status-bot',workspaceId:'scope-b'};
  let guide=await f.api(f.people.alice,'access','guide',input);assert.equal(guide.hardware.allowedOperations,0);assert.equal(decision(guide,f.devices.dave,'device.status').checks.find(row=>row.code==='owner-scope').allowed,false);
  const state=await f.api(f.people.alice,'team','state'),team=state.teams.find(row=>row.id===f.teamId),transfer=(await f.api(f.people.alice,'team','transferAdmin',{teamId:f.teamId,targetMemberId:f.members.bob,expectedRevision:team.revision,operationId:'guide-transfer'})).result;
  const current=(await f.api(f.people.bob,'team','state')).teams.find(row=>row.id===f.teamId);await f.api(f.people.bob,'team','acceptTransfer',{transferId:transfer.transferId,expectedRevision:current.revision,operationId:'guide-accept'});
  guide=await f.api(f.people.bob,'access','guide',input);assert.equal(guide.selected.ownerRole,'ceo');assert.equal(guide.canConfigure,true);assert.equal(guide.hardware.allowedOperations,1);
  const bot=await f.api(f.people.bob,'access','delegateBot',{teamId:f.teamId,botId:'status-bot'});assert.equal((await f.api(bot,'peer','read',f.request('bob','dave'))).result.ok,true);
});
test('missing source devices and removed owners remain denied even while old BOT grant declarations survive',async t=>{
  const f=await machineFixture(t),input={teamId:f.teamId,botId:'reader-bot',workspaceId:'scope-a'};
  await f.api(f.people.bob,'assets','revokeDevice',{teamId:f.teamId,deviceId:f.devices.bob,operationId:'guide-revoke-source'});
  let guide=await f.api(f.people.alice,'access','guide',input);assert.equal(guide.selected.sourceDeviceId,null);assert.equal(guide.hardware.allowedOperations,0);assert.equal(decision(guide,f.devices.carol,'files.read').checks.find(row=>row.code==='source-device').allowed,false);
  await f.api(f.people.alice,'team','removeMember',{teamId:f.teamId,memberId:f.members.bob,operationId:'guide-remove-owner'});
  guide=await f.api(f.people.alice,'access','guide',input);assert.equal(guide.selected.ownerActive,false);assert.equal(guide.hardware.allowedOperations,0);assert.equal(decision(guide,f.devices.carol,'files.read').checks.find(row=>row.code==='bot-owner').allowed,false);
});
test('BOT-to-BOT authority stays visibly denied or unavailable and all current BOT credentials are rejected by control routes',async t=>{
  const f=await machineFixture(t),guide=await f.api(f.people.alice,'access','guide',{teamId:f.teamId});
  assert.equal(guide.botManagement.delegationSupported,false);assert.equal(guide.botManagement.targetScope,'all-bots-including-self');assert.deepEqual(guide.botManagement.rows.map(row=>row.state),['denied','denied','unavailable','unavailable']);assert.equal(guide.boundaries.remoteShell,false);assert.equal(guide.boundaries.nativeBotRegistryConnected,false);
  const bot=await f.api(f.people.bob,'access','delegateBot',{teamId:f.teamId,botId:'status-bot'});
  for(const [group,action,body]of [['access','guide',{teamId:f.teamId}],['access','configure',{teamId:f.teamId,expectedVersion:1,policy:f.policy}],['access','delegateBot',{teamId:f.teamId,botId:'reader-bot'}],['console','configure',{teamId:f.teamId}],['team','removeMember',{teamId:f.teamId,memberId:f.members.carol}],['assets','search',{teamId:f.teamId,query:''}]])await f.api(bot,group,action,body,401);
  const empty={...f.policy,bots:[]};await f.api(f.people.alice,'access','configure',{teamId:f.teamId,expectedVersion:1,policy:empty});const noBots=await f.api(f.people.alice,'access','guide',{teamId:f.teamId});assert.equal(noBots.selected,null);assert.equal(noBots.hardware.totalOperations,0);
});
